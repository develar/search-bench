#!/usr/bin/env bun
// Step 17: the savings of step 16 as tokens and time, scaled from the sample to every call of the sessions, net of
// what accio itself costs, and the page that shows them (report/savings/index.html, in Russian: it is for the user).
//
// Per sampled call: tokens are bytes over the bytes per token of lib/shell.mjs; a turn rg needs more costs the median
// pause of the model between a tool result and its next call (step 1's `next.gapMs`) and one more read of the context
// (the session's context size after the call); a byte the answer adds stays in context for the model requests after it
// up to a compaction. A stratum (repository × kind) scales its mean to its calls; a 90% interval comes from a bootstrap
// over the calls of each stratum.
//
// Usage: bun 17-html-savings.mjs [--in data/savings.jsonl] [--calls data/calls.jsonl] [--out report/savings/index.html]
import {existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, join} from 'node:path'
import {parseArgs} from 'node:util'
import {lines, readJsonl} from './lib/jsonl.mjs'
import {repoOf} from './lib/paths.mjs'
import {BYTES_PER_TOKEN, callDir, tokensOf} from './lib/shell.mjs'
import {median, quantile, rng} from './lib/stats.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    in: {type: 'string', multiple: true, default: [join(HERE, 'data/savings.jsonl')]},
    calls: {type: 'string', default: join(HERE, 'data/calls.jsonl')},
    root: {type: 'string', default: join(homedir(), '.claude/projects')},
    rules: {type: 'string', default: join(homedir(), '.claude/rules/accio.md')},
    requests: {type: 'string', default: ''},
    out: {type: 'string', default: join(HERE, 'report/savings/index.html')},
    json: {type: 'string', default: ''},
    boot: {type: 'string', default: '2000'},
    seed: {type: 'string', default: '7'},
  },
})
// Several runs (one per repository, side by side) make one sample: their records and their strata join.
const inputs = opts.in.filter(existsSync)
const REQ_CACHE = opts.requests || inputs[0].replace(/\.jsonl$/, '-requests.json')
const metas = inputs.map(f => JSON.parse(readFileSync(f.replace(/\.jsonl$/, '-meta.json'), 'utf8')))
const meta = {...metas[0], repos: Object.assign({}, ...metas.map(m => m.repos)), strata: Object.assign({}, ...metas.map(m => m.strata)),
  perRepo: Object.assign({}, ...metas.map(m => Object.fromEntries(Object.keys(m.repos).map(r => [r, m.perRepo?.[r] ?? m.perStratum]))))}
if (new Set(metas.map(m => m.accioVersion)).size > 1) throw new Error(`the runs used different accio builds: ${metas.map(m => m.accioVersion).join(', ')}`)
const recs = (await Promise.all(inputs.map(f => readJsonl(f)))).flat()
const repos = Object.keys(meta.repos)
const KINDS = ['text', 'regex', 'file', 'symbol', 'references', 'implementations', 'semantic', 'context', 'trace', 'impact', 'tests']
const PLAIN = new Set(['text', 'regex', 'file'])
const KIND_NAME = {
  text: 'locate (текст)', regex: 'locate --mode regex', file: 'files', symbol: 'symbol', references: 'references',
  implementations: 'implementations', semantic: 'locate --mode semantic', context: 'context', trace: 'trace', impact: 'impact', tests: 'tests',
}

// --- the calls of the period: counts, pauses of the model, accio's own misses
const calls = (await readJsonl(opts.calls)).filter(c => c.tool === 'accio' && KINDS.includes(c.kind))
for (const c of calls) c.repo = repoOf(callDir(c))
const mine = calls.filter(c => repos.includes(c.repo))
const span = mine.map(c => c.tsStart).filter(Boolean).sort()
const period = {from: span[0], to: span.at(-1)}
const gaps = {}
for (const r of repos) gaps[r] = median(mine.filter(c => c.repo === r && c.next && c.next.gapMs > 0 && c.next.gapMs < 600_000).map(c => c.next.gapMs))
const allCtx = recs.map(r => r.stay?.ctx).filter(Boolean)
const ctxMedian = median(allCtx)

// --- per sampled call
function metrics(r) {
  const extraTurns = r.extra.turns + (r.read?.turns ?? 0)
  const aTok = tokensOf(r.accio.bytes, 'accio')
  const rgSearch = tokensOf(r.rg.bytes + r.extra.bytes, 'rg')
  const rgMin = rgSearch + tokensOf(r.read?.minBytes ?? 0, 'read')
  const rgWhole = rgSearch + (r.read?.turns ? tokensOf(r.read.wholeBytes, 'read') : 0)
  const stayN = r.stay?.requests ?? 0
  const ctx = r.stay?.ctx ?? ctxMedian
  const gap = gaps[r.repo] ?? 0
  const toolMs = r.rg.ms + r.extra.ms - r.accio.ms
  // The habit variant (`head`): no pipe after accio means a grep cut at 100 lines, a file past the cut one more search.
  const h = r.head
  const hTurns = h ? h.turns + r.extra.levelTurns + r.extra.libraryTurns + (r.read?.turns ?? 0) : extraTurns
  const hTok = h ? tokensOf(h.bytes + h.extraBytes + r.extra.levelBytes, 'rg') + tokensOf(r.read?.minBytes ?? 0, 'read') : rgMin
  const g = grepMs(r.repo)
  return {
    hTurns, dTokHead: hTok - aTok, dRereadHead: (hTok - aTok) * stayN + hTurns * ctx,
    // Time: a search costs what the agents' own greps took in that repository (median), not a whole-checkout rg;
    // every turn more costs the model's pause. Low: the grep cut at 100 lines; high: read whole.
    dMsLow: ((1 + (h ? h.turns + r.extra.levelTurns : r.extra.turns)) * (g ?? 0) - r.accio.ms) + hTurns * gap,
    aTok, rgTok: rgMin, dTok: rgMin - aTok, dTokWhole: rgWhole - aTok, turns: extraTurns,
    // The context the model reads again: the answer's tokens on every request it stays for, and the whole context on
    // every turn rg needs more.
    dReread: (rgMin - aTok) * stayN + extraTurns * ctx,
    toolMs, dMs: (1 + r.extra.turns) * (g ?? 0) - r.accio.ms + extraTurns * gap, missed: r.found.missing > 0 ? 1 : 0, rgCut: r.rg.cut ? 1 : 0,
  }
}
const req = await scanRequests()
// The time rg would take as the agents' own greps took in that repository (median): they scope a grep more narrowly
// than a whole-checkout rg, so this is the other end of the tool's time.
const grepMs = r => req.greps?.[r]?.msP50 ?? null
for (const r of recs) r.m = metrics(r)

// --- strata and scaling
const answered = s => Object.entries(s.byOutcome ?? {}).filter(([o]) => o !== 'error' && o !== 'missing').reduce((a, [, n]) => a + n, 0)
const strata = []
for (const [k, s] of Object.entries(meta.strata)) {
  const [repo, kind] = k.split(' ')
  strata.push({repo, kind, calls: answered(s), recs: recs.filter(r => r.repo === repo && r.kind === kind), skips: s.skips, candidates: s.candidates})
}
const byKind = Object.fromEntries(KINDS.map(k => [k, recs.filter(r => r.kind === k)]))
for (const s of strata) s.pool = s.recs.length ? s.recs : byKind[s.kind] // an unsampled stratum borrows its kind's mean
const METRICS = ['dTok', 'dTokWhole', 'dReread', 'dMs', 'toolMs', 'turns', 'missed', 'dTokHead', 'dRereadHead', 'dMsLow', 'hTurns']
const mean = (xs, f) => (xs.length ? xs.reduce((a, x) => a + f(x), 0) / xs.length : 0)
function total(group, metric) {
  return group.reduce((a, s) => a + s.calls * mean(s.pool, r => r.m[metric]), 0)
}
const rand = rng(Number(opts.seed))
function interval(group, metric) {
  const t = []
  for (let b = 0; b < Number(opts.boot); b++) {
    let sum = 0
    for (const s of group) {
      if (!s.pool.length) continue
      let m = 0
      for (let i = 0; i < s.pool.length; i++) m += s.pool[Math.floor(rand() * s.pool.length)].m[metric]
      sum += s.calls * (m / s.pool.length)
    }
    t.push(sum)
  }
  return [quantile(t, 0.05), quantile(t, 0.95)]
}
function summary(group) {
  const out = {calls: group.reduce((a, s) => a + s.calls, 0), sampled: group.reduce((a, s) => a + s.recs.length, 0)}
  for (const m of METRICS) out[m] = total(group, m)
  for (const m of ['dTok', 'dReread', 'dMs', 'dTokHead', 'dRereadHead', 'dMsLow']) out[m + 'CI'] = interval(group, m)
  const rs = group.flatMap(s => s.recs)
  out.aTokMed = median(rs.map(r => r.m.aTok))
  out.rgTokMed = median(rs.map(r => r.m.rgTok))
  out.missedShare = rs.length ? rs.filter(r => r.m.missed).length / rs.length : null
  out.cutShare = rs.length ? rs.filter(r => r.m.rgCut).length / rs.length : null
  out.turnsPer100 = rs.length ? (100 * rs.reduce((a, r) => a + r.m.turns, 0)) / rs.length : null
  out.toolMsMed = median(rs.map(r => r.m.toolMs))
  return out
}
const all = summary(strata)
const plain = summary(strata.filter(s => PLAIN.has(s.kind)))
const structural = summary(strata.filter(s => !PLAIN.has(s.kind)))
const kinds = KINDS.map(k => ({kind: k, ...summary(strata.filter(s => s.kind === k))})).filter(x => x.calls)
const perRepo = repos.map(r => ({repo: r, ...summary(strata.filter(s => s.repo === r))}))

// --- what accio costs: its rules in every model request, its failed calls, the waits for its index
async function scanRequests() {
  const key = `${period.from}..${period.to}`
  if (existsSync(REQ_CACHE)) {
    const c = JSON.parse(readFileSync(REQ_CACHE, 'utf8'))
    if (c.key === key && c.version === 4) return c
  }
  const since = Date.parse(period.from)
  const files = []
  const walk = d => {
    for (const e of readdirSync(d, {withFileTypes: true})) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.jsonl') && statSync(p).mtimeMs >= since) files.push(p)
    }
  }
  for (const e of readdirSync(opts.root)) if (!/^-private-(tmp|var)/.test(e)) walk(join(opts.root, e))
  const per = {} // repo → {requests, contexts, compactions}
  const bump = (repo, k, by = 1) => ((per[repo] ??= {requests: 0, contexts: 0, compactions: 0, ctxTokens: 0})[k] += by)
  // The agents' own greps: Bash commands that search with rg, grep -r, git grep or find, their time and output.
  const greps = []
  const SEARCH = /(^|[;&|(]\s*)(rg|grep\s+-[a-zA-Z]*[rR]|git\s+grep|find\s+\S+\s+-name)\b/
  for (const f of files) {
    const ids = new Map() // request → repo
    const pending = new Map()
    let fileRepo = null
    for await (const line of lines(f)) {
      if (line.includes('"name":"Bash"') && line.includes('"tool_use"')) {
        try {
          const r = JSON.parse(line)
          for (const b of r.message?.content ?? []) {
            const cmd = b.type === 'tool_use' && b.name === 'Bash' ? b.input?.command ?? '' : ''
            if (cmd && !cmd.includes('accio') && SEARCH.test(cmd) && r.timestamp) pending.set(b.id, {ts: r.timestamp, repo: repoOf(r.cwd)})
          }
        }
        catch {}
        continue
      }
      if (pending.size && line.includes('"tool_result"')) {
        const id = /"tool_use_id":"([^"]+)"/.exec(line)?.[1]
        const p = id && pending.get(id)
        if (p) {
          pending.delete(id)
          try {
            const r = JSON.parse(line)
            const out = r.toolUseResult && typeof r.toolUseResult === 'object' ? r.toolUseResult.stdout ?? '' : ''
            if (r.timestamp && p.ts >= period.from) greps.push({repo: p.repo, ms: Date.parse(r.timestamp) - Date.parse(p.ts), bytes: Buffer.byteLength(out)})
          }
          catch {}
        }
        continue
      }
      if (line.includes('"compact_boundary"') && line.includes('"subtype":"compact_boundary"')) {
        const ts = /"timestamp":"([^"]+)"/.exec(line)?.[1]
        const cwd = /"cwd":"([^"]+)"/.exec(line)?.[1]
        if (ts && ts >= period.from && ts <= period.to) bump(cwd ? repoOf(cwd) : fileRepo ?? 'other', 'compactions')
        continue
      }
      if (!line.includes('"type":"assistant"')) continue
      const i = line.lastIndexOf('"requestId":"')
      const j = line.lastIndexOf('"timestamp":"')
      if (i < 0 || j < 0) continue
      const ts = line.slice(j + 13, j + 37)
      if (ts < period.from || ts > period.to) continue
      const k = line.lastIndexOf('"cwd":"')
      const repo = k < 0 ? fileRepo ?? 'other' : repoOf(line.slice(k + 7, line.indexOf('"', k + 7)))
      fileRepo ??= repo
      const id = line.slice(i + 13, line.indexOf('"', i + 13))
      if (!ids.has(id)) {
        const u = line.slice(Math.max(0, line.lastIndexOf('"usage":{')))
        const num = re => Number(re.exec(u)?.[1] ?? 0)
        ids.set(id, {repo, ctx: num(/"input_tokens":(\d+)/) + num(/"cache_read_input_tokens":(\d+)/) + num(/"cache_creation_input_tokens":(\d+)/)})
      }
    }
    for (const {repo, ctx} of ids.values()) {
      bump(repo, 'requests')
      bump(repo, 'ctxTokens', ctx)
    }
    if (ids.size) bump(fileRepo, 'contexts')
  }
  const sum = k => Object.values(per).reduce((a, x) => a + x[k], 0)
  const byRepo = {}
  for (const g of greps) (byRepo[g.repo] ??= []).push(g)
  const grepStats = Object.fromEntries(Object.entries(byRepo).map(([r, gs]) => [r, {
    n: gs.length, msP50: median(gs.map(g => g.ms)), msP90: quantile(gs.map(g => g.ms), 0.9), bytesP50: median(gs.map(g => g.bytes)), bytesP90: quantile(gs.map(g => g.bytes), 0.9),
  }]))
  const c = {key, version: 4, files: files.length, requests: sum('requests'), contexts: sum('contexts'), compactions: sum('compactions'), perRepo: per, greps: grepStats}
  writeFileSync(REQ_CACHE, JSON.stringify(c, null, 1))
  return c
}
const rulesBytes = existsSync(opts.rules) ? statSync(opts.rules).size : 0
const rulesTok = tokensOf(rulesBytes, 'accio')
// The rules stand in every model request of every session; the measured savings are those of `rs`' sessions.
function rulesCost(rs) {
  const p = rs.map(r => req.perRepo?.[r] ?? {requests: 0, contexts: 0, compactions: 0, ctxTokens: 0})
  const s = k => p.reduce((a, x) => a + x[k], 0)
  return {bytes: rulesBytes, tokens: rulesTok, requests: s('requests'), ctxTokens: s('ctxTokens'), contexts: s('contexts'), compactions: s('compactions'), files: req.files,
    enter: rulesTok * (s('contexts') + s('compactions')), reread: rulesTok * s('requests')}
}
const errors = mine.filter(c => c.outcome === 'error')
const gapAll = median(mine.filter(c => c.next && c.next.gapMs > 0 && c.next.gapMs < 600_000).map(c => c.next.gapMs))
const latMed = {}
for (const k of KINDS) latMed[k] = median(mine.filter(c => c.kind === k && c.latencyMs && !c.refresh).map(c => c.latencyMs))
// Only a command that is one accio query and nothing else times the wait: a build or a test in the same command would
// count as accio's, and the queries of one command share its time. The rest of the waits are left out (a low bound).
const waits = mine.filter(c => c.refresh && c.latencyMs)
const cost = {
  rules: rulesCost(repos),
  errors: {calls: errors.length, tok: errors.reduce((a, c) => a + tokensOf(c.resultBytes ?? 0, 'accio'), 0), ms: errors.length * gapAll, reread: errors.length * ctxMedian},
  waits: {calls: waits.length, refreshCalls: mine.filter(c => c.refresh).length, ms: waits.reduce((a, c) => a + Math.max(0, c.latencyMs - (latMed[c.kind] ?? 0)), 0)},
}
const net = {
  tok: all.dTok - cost.rules.enter - cost.errors.tok,
  reread: all.dReread - cost.rules.reread - cost.errors.reread,
  ms: all.dMs - cost.errors.ms - cost.waits.ms,
  tokHead: all.dTokHead - cost.rules.enter - cost.errors.tok,
  rereadHead: all.dRereadHead - cost.rules.reread - cost.errors.reread,
  msLow: all.dMsLow - cost.errors.ms - cost.waits.ms,
}

// --- idea: no replay (rg over 280k files is no fair base), an estimate from the measured repositories' kinds
const EST = 'idea'
const estCalls = calls.filter(c => c.repo === EST)
function estimate() {
  const out = {calls: 0}
  for (const m of ['dTokHead', 'dTok', 'dRereadHead', 'dReread', 'dMsLow', 'dMs']) out[m] = 0
  for (const k of KINDS) {
    const n = estCalls.filter(c => c.kind === k && c.outcome !== 'error' && c.outcome !== 'missing').length
    out.calls += n
    for (const m of Object.keys(out)) if (m !== 'calls') out[m] += n * mean(byKind[k], r => r.m[m])
  }
  const errs = estCalls.filter(c => c.outcome === 'error')
  const rules = rulesCost([EST])
  out.cost = {rules, errors: errs.length}
  const errTok = errs.reduce((a, c) => a + tokensOf(c.resultBytes ?? 0, 'accio'), 0)
  out.net = {tokHead: out.dTokHead - rules.enter - errTok, tok: out.dTok - rules.enter - errTok,
    rereadHead: out.dRereadHead - rules.reread - errs.length * ctxMedian, reread: out.dReread - rules.reread - errs.length * ctxMedian,
    msLow: out.dMsLow - errs.length * gapAll, ms: out.dMs - errs.length * gapAll}
  return out
}
const idea = estCalls.length ? estimate() : null
const otherRepos = Object.keys(req.perRepo ?? {}).filter(r => !repos.includes(r) && r !== EST)
const otherRules = rulesCost(otherRepos)

// --- examples: per kind, the sampled call nearest the kind's median token saving
const examples = KINDS.map(k => {
  const rs = byKind[k]
  if (!rs.length) return null
  const med = median(rs.map(r => r.m.dTok))
  return rs.slice().sort((a, b) => Math.abs(a.m.dTok - med) - Math.abs(b.m.dTok - med))[0]
}).filter(Boolean)

const numbers = {idea, otherRules, period, meta: {accio: meta.accioVersion, rg: meta.rgVersion, repos: meta.repos, perStratum: meta.perStratum, seed: meta.seed, at: meta.at}, gaps, ctxMedian, all, plain, structural, kinds, perRepo, cost, net, bytesPerToken: BYTES_PER_TOKEN, sampled: recs.length}
mkdirSync(dirname(opts.out), {recursive: true})
writeFileSync(opts.json || opts.out.replace(/\.html$/, '.numbers.json'), JSON.stringify(numbers, null, 1))

// --- the page
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c])
const nf = (x, d = 0) => (x == null || !Number.isFinite(x) ? '–' : x.toLocaleString('ru-RU', {maximumFractionDigits: d, minimumFractionDigits: d}))
function ftok(x) {
  if (x == null || !Number.isFinite(x)) return '–'
  const a = Math.abs(x)
  const s = x < 0 ? '−' : ''
  if (a >= 1e9) return `${s}${nf(a / 1e9, 1)} млрд`
  if (a >= 1e6) return `${s}${nf(a / 1e6, 1)} млн`
  if (a >= 1e4) return `${s}${nf(a / 1e3, 0)} тыс.`
  return `${s}${nf(a, 0)}`
}
function fdur(ms) {
  if (ms == null || !Number.isFinite(ms)) return '–'
  const s = ms < 0 ? '−' : ''
  const a = Math.abs(ms)
  if (a >= 3600_000) return `${s}${nf(a / 3600_000, 1)} ч`
  if (a >= 60_000) return `${s}${nf(a / 60_000, 0)} мин`
  if (a >= 1000) return `${s}${nf(a / 1000, 1)} с`
  return `${s}${nf(a, 0)} мс`
}
// A range low … high in order; one value when both ends print the same.
const span2 = (a, b, f) => {
  const [lo, hi] = a <= b ? [a, b] : [b, a]
  return f(lo) === f(hi) ? f(lo) : `${f(lo)} … ${f(hi)}`
}
const pctf = x => (x == null ? '–' : `${nf(100 * x, 0)} %`)
const ci = ([lo, hi], f) => `90 %: ${f(lo)} … ${f(hi)}`
const fday = ts => new Date(ts).toLocaleDateString('ru-RU', {day: 'numeric', month: 'long'})

// A bar per row on one scale; a negative value (rg was shorter) draws to the left of the zero line in the cost ink.
function bars(rows, metric, fmt) {
  const max = Math.max(...rows.map(r => Math.abs(r[metric])), 1)
  const neg = rows.some(r => r[metric] < 0)
  const zero = neg ? 30 : 0
  return rows.map(r => {
    const w = (Math.abs(r[metric]) / max) * (100 - zero)
    const left = r[metric] < 0 ? zero - Math.min(zero, (Math.abs(r[metric]) / max) * zero) : zero
    return `<div class="bar" title="${esc(fmt(r[metric]))}"><span class="zero" style="left:${zero}%"></span><span class="fill ${r[metric] < 0 ? 'neg' : ''}" style="left:${left}%;width:${r[metric] < 0 ? zero - left : w}%"></span></div>`
  })
}

function kindTable() {
  const rows = [...kinds].sort((a, b) => (PLAIN.has(a.kind) === PLAIN.has(b.kind) ? b.dTok - a.dTok : PLAIN.has(a.kind) ? -1 : 1))
  const tb = bars(rows, 'dTokHead', ftok)
  let group = null
  const out = []
  rows.forEach((r, i) => {
    const g = PLAIN.has(r.kind) ? 'Обычный поиск: текст, regex, имена файлов' : 'Структурные команды'
    if (g !== group) {
      out.push(`<tr class="grp"><th colspan="7">${g}</th></tr>`)
      group = g
    }
    if (!r.sampled) {
      out.push(`<tr><th scope="row"><code>${esc(KIND_NAME[r.kind])}</code><span class="sub">${nf(r.calls)} вызовов</span></th><td colspan="6" class="note">нет в выборке: шаг 1 не разобрал ответы этих вызовов, в итоги не входит</td></tr>`)
      return
    }
    out.push(`<tr><th scope="row"><code>${esc(KIND_NAME[r.kind])}</code><span class="sub">${nf(r.calls)} вызовов, в выборке ${r.sampled}</span></th>
<td class="r">${ftok(r.aTokMed)}</td><td class="r">${ftok(r.rgTokMed)}</td><td class="bars">${tb[i]}</td><td class="r">${span2(r.dTokHead, r.dTok, ftok)}</td><td class="r">${nf(r.turnsPer100, 0)}</td><td class="r">${span2(r.dMsLow, r.dMs, fdur)}</td></tr>`)
  })
  return `<div class="tw"><table class="kt"><thead><tr><th>Команда</th><th class="r">accio<span class="sub">медиана</span></th><th class="r">rg<span class="sub">медиана</span></th><th>Экономия (rg до 100 строк)</th><th class="r">токенов</th><th class="r">ходов rg<span class="sub">на 100 вызовов</span></th><th class="r">время</th></tr></thead><tbody>${out.join('')}</tbody></table></div>`
}

function repoTable() {
  return `<div class="tw"><table><thead><tr><th>Репозиторий</th><th class="r">вызовов</th><th class="r">токенов в контекст</th><th class="r">перечитывания контекста</th><th class="r">время</th><th class="r">пауза модели, медиана</th></tr></thead><tbody>${perRepo.map(r => `<tr><th scope="row">${esc(r.repo)}<span class="sub">HEAD ${esc(meta.repos[r.repo]?.head?.slice(0, 10))}, в выборке ${r.sampled}</span></th><td class="r">${nf(r.calls)}</td><td class="r">${span2(r.dTokHead, r.dTok, ftok)}</td><td class="r">${span2(r.dRereadHead, r.dReread, ftok)}</td><td class="r">${span2(r.dMsLow, r.dMs, fdur)}</td><td class="r">${fdur(gaps[r.repo])}</td></tr>`).join('')}</tbody></table></div>`
}

function costTable() {
  const c = cost
  return `<div class="tw"><table><thead><tr><th>Расход accio</th><th class="r">токенов в контекст</th><th class="r">перечитывания</th><th class="r">время</th></tr></thead><tbody>
<tr><th scope="row">Правила accio в префиксе каждого запроса<span class="sub"><code>~/.claude/rules/accio.md</code>: ${nf(c.rules.bytes)} байт ≈ ${nf(c.rules.tokens)} токенов × ${nf(c.rules.requests)} запросов модели в ${nf(c.rules.contexts)} контекстах</span></th><td class="r">${ftok(c.rules.enter)}</td><td class="r">${ftok(c.rules.reread)}</td><td class="r">–</td></tr>
<tr><th scope="row">Вызовы accio с ошибкой<span class="sub">${nf(c.errors.calls)} вызовов: их вывод и ход на повтор</span></th><td class="r">${ftok(c.errors.tok)}</td><td class="r">${ftok(c.errors.reread)}</td><td class="r">${fdur(c.errors.ms)}</td></tr>
<tr><th scope="row">Ожидание сборки или обновления индекса<span class="sub">${nf(c.waits.calls)} из ${nf(c.waits.refreshCalls)} вызовов с пометкой о сборке: только те, где команда — один accio; время сверх медианы своей команды</span></th><td class="r">–</td><td class="r">–</td><td class="r">${fdur(c.waits.ms)}</td></tr>
<tr><th scope="row">Правила в сессиях остальных проектов<span class="sub">${nf(otherRules.requests)} запросов модели вне ${[...repos, EST].join(', ')}; в итоги не входит</span></th><td class="r">${ftok(otherRules.enter)}</td><td class="r">${ftok(otherRules.reread)}</td><td class="r">–</td></tr>
</tbody></table></div>`
}

function exampleBlock(r) {
  const m = r.m
  const notes = [...r.extra.notes, r.read?.turns ? `Read ${r.read.files} файл(ов) для ${r.read.lines} строк исходника` : null].filter(Boolean)
  return `<details class="ex"><summary><code>${esc(KIND_NAME[r.kind])}</code> ${esc(r.q.slice(0, 90))} <span class="sub-i">${esc(r.repo)} · accio ${ftok(m.aTok)} · rg ${ftok(m.rgTok)} · +${m.turns} ход(а)</span></summary>
<div class="cols"><div><h3>accio</h3><code class="cmd">accio ${esc(r.accio.argv.map(a => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' '))}${r.suffix ? ' | ' + esc(r.suffix) : ''}</code><pre>${esc(r.heads.accio)}</pre></div>
<div><h3>rg</h3><code class="cmd">${esc(r.rg.argv.map(a => (/[\s|()\\]/.test(a) && !a.startsWith('|') ? `'${a}'` : a)).join(' '))}${r.suffix ? ' | ' + esc(r.suffix) : ''}</code><pre>${esc(r.heads.rg || '(пусто)')}</pre>${notes.length ? `<p class="note">Дальше без accio: ${esc(notes.join('; '))}.</p>` : ''}</div></div></details>`
}

const loadMed = median(recs.map(r => r.load))
const tile = (label, value, sub) => `<div class="tile"><div class="tl">${label}</div><div class="tv">${value}</div><div class="ts">${sub}</div></div>`
const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Что сэкономил accio</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap">
<style>
:root { --bg: #f6f7f9; --panel: #fff; --fg: #15171a; --fg2: #555c66; --muted: #7a818c; --line: #e4e7eb; --soft: #eef0f3;
  --accio: #257de0; --cost: #aeb5bf; --sans: Inter, -apple-system, "Segoe UI", Roboto, sans-serif; --mono: "JetBrains Mono", ui-monospace, Menlo, monospace }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #111316; --panel: #191b1f; --fg: #eceef1; --fg2: #b3b9c2; --muted: #8b929c; --line: #2c3036; --soft: #23262b; --accio: #338ced; --cost: #59606a; color-scheme: dark } }
:root[data-theme="dark"] { --bg: #111316; --panel: #191b1f; --fg: #eceef1; --fg2: #b3b9c2; --muted: #8b929c; --line: #2c3036; --soft: #23262b; --accio: #338ced; --cost: #59606a; color-scheme: dark }
* { box-sizing: border-box }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 var(--sans); padding: 40px 16px 64px }
main { max-width: 980px; margin: 0 auto; display: grid; gap: 28px }
h1 { font-size: clamp(28px, 5vw, 40px); margin: 0; letter-spacing: -.02em; line-height: 1.15 }
h2 { font-size: 22px; margin: 0 } h3 { font-size: 14px; margin: 0 0 6px; color: var(--fg2) }
p { margin: 0; max-width: 72ch } section { display: grid; gap: 14px; min-width: 0 }
.lede { font-size: 17px; color: var(--fg2) } .facts { color: var(--muted); font-size: 13px }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px }
.tile { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; display: grid; gap: 4px }
.tl { font-size: 13px; color: var(--fg2) } .tv { font-size: 22px; line-height: 1.25; font-weight: 700; letter-spacing: -.01em; font-variant-numeric: tabular-nums } .ts { font-size: 12.5px; color: var(--muted) }
.tw { overflow-x: auto; background: var(--panel); border: 1px solid var(--line); border-radius: 10px }
table { border-collapse: collapse; width: 100%; font-size: 14px }
th, td { padding: 8px 12px; text-align: left; vertical-align: middle }
thead th { font-size: 12px; color: var(--muted); font-weight: 600; border-bottom: 1px solid var(--line) }
tbody th { font-weight: 500 } tbody tr + tr > * { border-top: 1px solid var(--soft) }
tr.grp th { font-size: 11.5px; text-transform: uppercase; letter-spacing: .07em; color: var(--muted); font-weight: 600; padding-top: 16px }
td.r, th.r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap }
.kt tbody th { min-width: 150px } .kt th code { white-space: nowrap }
.sub { display: block; color: var(--muted); font-size: 12px; font-weight: 400 } .sub-i { color: var(--muted); font-size: 12px }
td.bars { min-width: 110px; width: 18% }
.bar { position: relative; height: 12px } .bar .zero { position: absolute; top: -3px; bottom: -3px; width: 1px; background: var(--muted) }
.bar .fill { position: absolute; top: 0; bottom: 0; background: var(--accio); border-radius: 0 4px 4px 0 } .bar .fill.neg { background: var(--cost); border-radius: 4px 0 0 4px }
code { font-family: var(--mono); font-size: 12.5px; overflow-wrap: anywhere } td code, p code, li code, th code { background: var(--soft); padding: 1px 5px; border-radius: 4px }
.note { font-size: 13.5px; color: var(--fg2) } .warn { font-size: 13.5px; color: var(--fg2); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; max-width: none }
ul { margin: 0; padding-left: 20px; display: grid; gap: 8px; color: var(--fg2); max-width: 80ch }
details { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 0 14px }
details > summary { cursor: pointer; padding: 11px 0; font-size: 14px; color: var(--fg2) } details[open] > summary { border-bottom: 1px solid var(--soft); margin-bottom: 10px }
.ex .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; padding-bottom: 12px } .ex .cols > div { min-width: 0 }
.ex pre { font: 11.5px/1.45 var(--mono); overflow-x: auto; background: var(--soft); border-radius: 6px; padding: 8px 10px; margin: 6px 0; max-height: 320px }
code.cmd { display: block; background: none; padding: 0; color: var(--fg2) }
.split { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px }
</style>
</head>
<body><main>
<header style="display:grid;gap:12px">
<h1>Что сэкономил accio в моих сессиях</h1>
<p class="lede">${nf(all.calls)} вызовов accio агентами Claude Code с ${fday(period.from)} по ${fday(period.to)} в ${repos.join(', ')}. ${all.sampled} из них прогнаны заново: через accio и через тот rg, который агент набрал бы сам. Итог за период, нетто после расходов самого accio: в контекст попало на ${span2(net.tokHead, net.tok, ftok)} токенов меньше, ${span2(net.rereadHead, net.reread, ftok)} токенов контекста не пришлось перечитывать, сэкономлено ${span2(net.msLow, net.ms, fdur)}. Нижняя граница — если агент режет вывод rg через <code>| head -100</code>, верхняя — если читает его целиком.</p>
<p class="facts">${esc(meta.accioVersion)} · ${esc(meta.rgVersion)} · выборка на команду: ${Object.entries(meta.perRepo).map(([r, n]) => `${r} ${n}`).join(', ')}, seed ${meta.seed} · прогон ${esc(meta.at.slice(0, 16).replace('T', ' '))} UTC</p>
${loadMed > 8 ? `<p class="warn">accio замерен на занятом ноутбуке (load average около ${nf(loadMed)}), на тихой машине он быстрее, так что экономия времени занижена. Время поиска без accio взято из сессий, а не из повтора.</p>` : ''}
</header>

<section>
<h2>Итог</h2>
<div class="tiles">
${tile('Токенов меньше в контексте', `${span2(net.tokHead, net.tok, ftok)}`, `нетто, за период. Нижняя граница: агент режет rg до 100 строк (${ci(all.dTokHeadCI, ftok)} до вычета расходов). Верхняя: вывод rg целиком, до 30 000 символов Bash (${ci(all.dTokCI, ftok)})`)}
${tile('Перечитывания контекста', `${span2(net.rereadHead, net.reread, ftok)}`, `нетто; за период модель прочитала в этих сессиях ${ftok(cost.rules.ctxTokens)} токенов контекста, то есть без accio было бы на ${span2(net.rereadHead / cost.rules.ctxTokens, net.reread / cost.rules.ctxTokens, pctf)} больше. Ответ остаётся в контексте до сжатия; лишний ход перечитывает весь контекст (медиана ${ftok(ctxMedian)})`)}
${tile('Время', `${span2(net.msLow, net.ms, fdur)}`, `нетто. Поиск без accio стоит столько, сколько шли grep агентов в этих сессиях (медиана), каждый лишний ход — пауза модели. Нижняя граница: rg режется до 100 строк, верхняя: читается целиком`)}
${tile('Лишних ходов без accio', `${span2(all.hTurns, all.turns, nf)}`, `${nf(all.turnsPer100, 0)} на 100 вызовов при выводе целиком: сузить поиск, прочитать тело, пройти уровень дерева вызовов`)}
</div>
<p class="note">Вычтенные расходы accio: правила в каждом запросе модели (${ftok(cost.rules.reread)} перечитываний), вызовы с ошибкой, ожидание индекса. Подробно в таблице «Расходы самого accio».</p>
</section>

<section>
<h2>Обычный поиск против структурных команд</h2>
<div class="split">
${tile('Обычный поиск: text, regex, files', `${span2(plain.dTokHead, plain.dTok, ftok)}`, `токенов, ${nf(plain.calls)} вызовов · время ${span2(plain.dMsLow, plain.dMs, fdur)} · ${nf(plain.turnsPer100, 0)} лишних ходов rg на 100`)}
${tile('Структурные: symbol, references, context, trace…', `${span2(structural.dTokHead, structural.dTok, ftok)}`, `токенов, ${nf(structural.calls)} вызовов · время ${span2(structural.dMsLow, structural.dMs, fdur)} · ${nf(structural.turnsPer100, 0)} лишних ходов rg на 100`)}
</div>
${kindTable()}
<p class="note">Медианы показывают, сколько агент видит за один вызов, уже с его пайпом (<code>| head</code>) и обрезкой Bash на 30 000 символов. Вывод rg сравнивается с ответом accio по одному вопросу. Серая полоса влево значит, что rg вышел короче: например, accio добавил оглавление файла, а rg — нет.</p>
</section>

<section>
<h2>По репозиториям</h2>
${repoTable()}
</section>

${idea ? `<section>
<h2>idea — оценка без повтора</h2>
<p class="note">На idea повтор не шёл: rg по 280k файлам идёт около минуты и грузит машину, а агенты так не ищут. Здесь средние каждой команды из accio и branch-deck умножены на ${nf(idea.calls)} вызовов idea, минус расходы accio в сессиях idea (правила в ${nf(idea.cost.rules.requests)} запросах, ${nf(idea.cost.errors)} вызовов с ошибкой). Это оценка, а не замер: ответы в idea крупнее, а rg там шумнее.</p>
<div class="tiles">
${tile('Токенов меньше в контексте', `${span2(idea.net.tokHead, idea.net.tok, ftok)}`, 'нетто, оценка')}
${tile('Перечитывания контекста', `${span2(idea.net.rereadHead, idea.net.reread, ftok)}`, 'нетто, оценка')}
${tile('Время', `${span2(idea.net.msLow, idea.net.ms, fdur)}`, 'нетто, оценка')}
</div>
</section>` : ''}

<section>
<h2>Расходы самого accio</h2>
${costTable()}
</section>

<section>
<h2>Пример на каждую команду</h2>
<p class="note">Вызов с типичной для своей команды экономией: что показал accio и что показал бы rg.</p>
${examples.map(exampleBlock).join('\n')}
</section>

<section>
<h2>Что эта оценка не говорит</h2>
<ul>
<li><b>Это экономия на вызове, а не на задаче.</b> В контролируемом A/B (SWE-bench Pro, 40 задач × 2, 7 ноября) агенту с rg понадобилось 344 тыс. токенов на задачу, а агенту с инструкцией accio — 399 тыс. Агент с accio задаёт больше вопросов и платит за инструкцию в каждом запросе. Сумма по вызовам не предсказывает итог задачи: это видно только по парным прогонам.</li>
<li><b>Замены rg — нижняя граница его цены.</b> Узкий повторный поиск берёт каталог нужного файла, который агент знал бы только случайно. Чтение тела — ровно те строки, что показал accio. Если файла нет в тексте вовсе (переопределение, алиас), считается один ход без байтов. Для <code>context</code> и <code>semantic</code> rg ищет идентификаторы из вопроса, это оценка.</li>
<li><b>Время поиска без accio — по реальным grep агентов, а не по повтору.</b> ${Object.entries(req.greps ?? {}).filter(([r]) => r in gaps).map(([r, g]) => `${r}: ${nf(g.n)} grep, медиана ${fdur(g.msP50)}, p90 ${fdur(g.msP90)}`).join('; ')}. rg по всему checkout был бы медленнее, но агенты так не ищут: они сужают grep до каталога, и время на поиск этого каталога сидит в лишних ходах.</li>
<li><b>Качество ответов не сравнивается.</b> Считается только, видит ли агент файлы из ответа accio. Ошибки accio, после которых агент шёл в grep, вычтены лишь в части вызовов с ошибкой.</li>
<li><b>Повтор шёл на сегодняшнем HEAD, а не на коммите сессии.</b> Вызовы, имена из которых исчезли, пропущены. Claude Code хранит сессии 30 дней, отсюда начало периода.</li>
<li><b>Токены здесь — o200k, не счёт провайдера.</b> Отношение байт к токену взято из замера accio tokens (accio ${BYTES_PER_TOKEN.accio}, rg ${BYTES_PER_TOKEN.rg}, исходник ${BYTES_PER_TOKEN.read}). У rg оно выше, поэтому оценка экономии занижена. Цены не считаются: перечитывание контекста стоит дешевле нового токена.</li>
</ul>
</section>

<details><summary>Метод</summary>
<ul>
<li>Шаг 1 search-bench собирает вызовы accio из файлов сессий <code>~/.claude/projects</code>. Репозиторий вызова определяется по каталогу, в котором он шёл (<code>cd … &amp;&amp; accio</code>).</li>
<li>Выборка: разные вызовы на каждую пару «репозиторий × команда» (${Object.entries(meta.perRepo).map(([r, n]) => `${r} — ${n}`).join(', ')}; на idea меньше, потому что rg там идёт около минуты), с seed ${meta.seed}. Вызовы с <code>--project</code> и <code>--ref</code> пропущены, пропущены и те, на которые accio сегодня отвечает пусто.</li>
<li>accio запускается с флагами, scope и пайпом агента. rg получает тот же вопрос: <code>locate</code> → <code>rg -n -S -F</code>; <code>symbol X</code> → объявление <code>(class|fun|fn|…)\\s+X</code>; <code>references</code>, <code>trace</code>, <code>impact</code>, <code>tests</code> → <code>rg -w X</code>; <code>implementations</code> → <code>X</code> после <code>extends</code>, <code>implements</code>, <code>:</code> или в <code>impl X for</code>; <code>files</code> → <code>rg --files</code> с фильтром по имени. Медиана из ${meta.reps} повторов; rg дольше 2 с — один раз.</li>
<li>Лишние ходы rg считаются так. Если в видимом выводе нет одного из первых пяти файлов accio, rg повторяется в каталогах этих файлов. Если тексту такой файл неизвестен, считается ещё один ход. Для показанного accio исходника добавляется Read, если агент не прочитал этот файл и так. Для <code>trace</code> и <code>impact</code> — по поиску на каждый следующий уровень дерева.</li>
<li>Ход модели стоит медианной паузы между результатом инструмента и следующим вызовом в сессиях этого репозитория (${repos.map(r => `${r} ${fdur(gaps[r])}`).join(', ')}) и одного перечитывания контекста. Размер контекста берётся из первого запроса после вызова, медиана ${ftok(ctxMedian)}.</li>
<li>Ответ остаётся в контексте до сжатия или до конца сессии: экономия токенов умножается на число запросов модели после вызова.</li>
<li>Масштаб: средняя страты × число её вызовов (без ошибок), интервал 90 % — бутстрап ${opts.boot} раз внутри страт. Страта без выборки берёт среднее своей команды.</li>
<li>Правила accio: размер файла × запросы модели в ${nf(req.files)} файлах сессий за период (без экспериментов в <code>/private/tmp</code>), запись в контекст — раз на контекст и на каждое сжатие.</li>
<li>Код: search-bench <code>16-savings.mjs</code>, <code>17-html-savings.mjs</code>, <code>lib/shell.mjs</code>. Числа страницы лежат в <code>index.numbers.json</code>.</li>
</ul>
</details>
</main></body></html>
`
writeFileSync(opts.out, html)
console.log(`wrote ${opts.out} (${(Buffer.byteLength(html) / 1024).toFixed(0)} KB); net: ${ftok(net.tok)} tokens, ${ftok(net.reread)} rereads, ${fdur(net.ms)}`)
