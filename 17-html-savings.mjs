#!/usr/bin/env bun
// Step 17: the savings of step 16 as tokens and time, scaled from the sample to every call of the sessions, net of
// what accio itself costs, and the page that shows them (report/savings/index.html).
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
  text: 'locate (text)', regex: 'locate --mode regex', file: 'files', symbol: 'symbol', references: 'references',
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
const nf = (x, d = 0) => (x == null || !Number.isFinite(x) ? '–' : x.toLocaleString('en-US', {maximumFractionDigits: d, minimumFractionDigits: d}))
function ftok(x) {
  if (x == null || !Number.isFinite(x)) return '–'
  const a = Math.abs(x)
  const s = x < 0 ? '−' : ''
  if (a >= 1e9) return `${s}${nf(a / 1e9, 1)}B`
  if (a >= 1e6) return `${s}${nf(a / 1e6, 1)}M`
  if (a >= 1e4) return `${s}${nf(a / 1e3, 0)}k`
  return `${s}${nf(a, 0)}`
}
function fdur(ms) {
  if (ms == null || !Number.isFinite(ms)) return '–'
  const s = ms < 0 ? '−' : ''
  const a = Math.abs(ms)
  if (a >= 3600_000) return `${s}${nf(a / 3600_000, 1)} h`
  if (a >= 60_000) return `${s}${nf(a / 60_000, 0)} min`
  if (a >= 1000) return `${s}${nf(a / 1000, 1)} s`
  return `${s}${nf(a, 0)} ms`
}
// A range low … high in order; one value when both ends print the same.
const span2 = (a, b, f) => {
  const [lo, hi] = a <= b ? [a, b] : [b, a]
  return f(lo) === f(hi) ? f(lo) : `${f(lo)} … ${f(hi)}`
}
const pctf = x => (x == null ? '–' : `${nf(100 * x, 0)}%`)
const ci = ([lo, hi], f) => `90%: ${f(lo)} … ${f(hi)}`
const fday = ts => new Date(ts).toLocaleDateString('en-US', {day: 'numeric', month: 'long'})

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
    const g = PLAIN.has(r.kind) ? 'Plain search: text, regex, file names' : 'Structural commands'
    if (g !== group) {
      out.push(`<tr class="grp"><th colspan="7">${g}</th></tr>`)
      group = g
    }
    if (!r.sampled) {
      out.push(`<tr><th scope="row"><code>${esc(KIND_NAME[r.kind])}</code><span class="sub">${nf(r.calls)} calls</span></th><td colspan="6" class="note">not sampled: step 1 could not read the answers of these calls; left out of the totals</td></tr>`)
      return
    }
    out.push(`<tr><th scope="row"><code>${esc(KIND_NAME[r.kind])}</code><span class="sub">${nf(r.calls)} calls, ${r.sampled} sampled</span></th>
<td class="r">${ftok(r.aTokMed)}</td><td class="r">${ftok(r.rgTokMed)}</td><td class="bars">${tb[i]}</td><td class="r">${span2(r.dTokHead, r.dTok, ftok)}</td><td class="r">${nf(r.turnsPer100, 0)}</td><td class="r">${span2(r.dMsLow, r.dMs, fdur)}</td></tr>`)
  })
  return `<div class="tw"><table class="kt"><thead><tr><th>Command</th><th class="r">accio<span class="sub">median</span></th><th class="r">rg<span class="sub">median</span></th><th>Saved (rg cut at 100 lines)</th><th class="r">tokens</th><th class="r">rg turns<span class="sub">per 100 calls</span></th><th class="r">time</th></tr></thead><tbody>${out.join('')}</tbody></table></div>`
}

function repoTable() {
  return `<div class="tw"><table><thead><tr><th>Repository</th><th class="r">calls</th><th class="r">tokens into context</th><th class="r">context re-reads</th><th class="r">time</th><th class="r">model pause, median</th></tr></thead><tbody>${perRepo.map(r => `<tr><th scope="row">${esc(r.repo)}<span class="sub">HEAD ${esc(meta.repos[r.repo]?.head?.slice(0, 10))}, ${r.sampled} sampled</span></th><td class="r">${nf(r.calls)}</td><td class="r">${span2(r.dTokHead, r.dTok, ftok)}</td><td class="r">${span2(r.dRereadHead, r.dReread, ftok)}</td><td class="r">${span2(r.dMsLow, r.dMs, fdur)}</td><td class="r">${fdur(gaps[r.repo])}</td></tr>`).join('')}</tbody></table></div>`
}

function costTable() {
  const c = cost
  return `<div class="tw"><table><thead><tr><th>accio's cost</th><th class="r">tokens into context</th><th class="r">re-reads</th><th class="r">time</th></tr></thead><tbody>
<tr><th scope="row">accio's rules in the prefix of every request<span class="sub"><code>~/.claude/rules/accio.md</code>: ${nf(c.rules.bytes)} bytes ≈ ${nf(c.rules.tokens)} tokens × ${nf(c.rules.requests)} model requests in ${nf(c.rules.contexts)} contexts</span></th><td class="r">${ftok(c.rules.enter)}</td><td class="r">${ftok(c.rules.reread)}</td><td class="r">–</td></tr>
<tr><th scope="row">accio calls that failed<span class="sub">${nf(c.errors.calls)} calls: their output and a turn to retry</span></th><td class="r">${ftok(c.errors.tok)}</td><td class="r">${ftok(c.errors.reread)}</td><td class="r">${fdur(c.errors.ms)}</td></tr>
<tr><th scope="row">Waiting for the index to build or refresh<span class="sub">${nf(c.waits.calls)} of ${nf(c.waits.refreshCalls)} calls marked as building: only commands that are one accio call; time above their command's median</span></th><td class="r">–</td><td class="r">–</td><td class="r">${fdur(c.waits.ms)}</td></tr>
<tr><th scope="row">The rules in the sessions of other projects<span class="sub">${nf(otherRules.requests)} model requests outside ${[...repos, EST].join(', ')}; not in the totals</span></th><td class="r">${ftok(otherRules.enter)}</td><td class="r">${ftok(otherRules.reread)}</td><td class="r">–</td></tr>
</tbody></table></div>`
}

function exampleBlock(r) {
  const m = r.m
  const notes = [...r.extra.notes, r.read?.turns ? `Read ${r.read.files} file(s) for ${r.read.lines} lines of source` : null].filter(Boolean)
  return `<details class="ex"><summary><code>${esc(KIND_NAME[r.kind])}</code> ${esc(r.q.slice(0, 90))} <span class="sub-i">${esc(r.repo)} · accio ${ftok(m.aTok)} · rg ${ftok(m.rgTok)} · +${m.turns} turn(s)</span></summary>
<div class="cols"><div><h3>accio</h3><code class="cmd">accio ${esc(r.accio.argv.map(a => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' '))}${r.suffix ? ' | ' + esc(r.suffix) : ''}</code><pre>${esc(r.heads.accio)}</pre></div>
<div><h3>rg</h3><code class="cmd">${esc(r.rg.argv.map(a => (/[\s|()\\]/.test(a) && !a.startsWith('|') ? `'${a}'` : a)).join(' '))}${r.suffix ? ' | ' + esc(r.suffix) : ''}</code><pre>${esc(r.heads.rg || '(empty)')}</pre>${notes.length ? `<p class="note">Then, without accio: ${esc(notes.join('; '))}.</p>` : ''}</div></div></details>`
}

const loadMed = median(recs.map(r => r.load))
const tile = (label, value, sub) => `<div class="tile"><div class="tl">${label}</div><div class="tv">${value}</div><div class="ts">${sub}</div></div>`
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>What accio saved</title>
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
<h1>What accio saved in my sessions</h1>
<p class="lede">${nf(all.calls)} accio calls by Claude Code agents from ${fday(period.from)} to ${fday(period.to)} in ${repos.join(' and ')}. ${all.sampled} of them ran again, once through accio and once through the rg the agent would have typed itself. Over the period, net of what accio itself costs: ${span2(net.tokHead, net.tok, ftok)} fewer tokens entered the context, ${span2(net.rereadHead, net.reread, ftok)} context tokens were not read again, and ${span2(net.msLow, net.ms, fdur)} were saved. The low end assumes the agent cuts rg's output with <code>| head -100</code>; the high end, that it reads all of it.</p>
<p class="facts">${esc(meta.accioVersion)} · ${esc(meta.rgVersion)} · sample per command: ${Object.entries(meta.perRepo).map(([r, n]) => `${r} ${n}`).join(', ')}, seed ${meta.seed} · run ${esc(meta.at.slice(0, 16).replace('T', ' '))} UTC</p>
${loadMed > 8 ? `<p class="warn">accio was timed on a busy laptop (load average about ${nf(loadMed)}); it is faster on a quiet machine, so the time saved is understated. The time of a search without accio comes from the sessions, not from the replay.</p>` : ''}
</header>

<section>
<h2>Summary</h2>
<div class="tiles">
${tile('Fewer tokens in context', `${span2(net.tokHead, net.tok, ftok)}`, `net, over the period. Low end: the agent cuts rg at 100 lines (${ci(all.dTokHeadCI, ftok)} before costs). High end: all of rg's output, up to Bash's 30,000 characters (${ci(all.dTokCI, ftok)})`)}
${tile('Context re-reads avoided', `${span2(net.rereadHead, net.reread, ftok)}`, `net; the model read ${ftok(cost.rules.ctxTokens)} context tokens in these sessions over the period, so without accio it would have read ${span2(net.rereadHead / cost.rules.ctxTokens, net.reread / cost.rules.ctxTokens, pctf)} more. An answer stays in context until a compaction; each extra turn reads the whole context again (median ${ftok(ctxMedian)})`)}
${tile('Time', `${span2(net.msLow, net.ms, fdur)}`, `net. A search without accio costs what the agents' own greps took in these sessions (median); each extra turn costs the model's pause. Low end: rg cut at 100 lines; high end: read whole`)}
${tile('Extra turns without accio', `${span2(all.hTurns, all.turns, nf)}`, `${nf(all.turnsPer100, 0)} per 100 calls with the whole output: narrow the search, read a body, walk a level of a call tree`)}
</div>
<p class="note">accio's costs taken off: its rules in every model request (${ftok(cost.rules.reread)} re-reads), its failed calls, the waits for its index. Details in “accio's own costs”.</p>
</section>

<section>
<h2>Plain search versus structural commands</h2>
<div class="split">
${tile('Plain search: text, regex, files', `${span2(plain.dTokHead, plain.dTok, ftok)}`, `tokens, ${nf(plain.calls)} calls · time ${span2(plain.dMsLow, plain.dMs, fdur)} · ${nf(plain.turnsPer100, 0)} extra rg turns per 100`)}
${tile('Structural: symbol, references, context, trace…', `${span2(structural.dTokHead, structural.dTok, ftok)}`, `tokens, ${nf(structural.calls)} calls · time ${span2(structural.dMsLow, structural.dMs, fdur)} · ${nf(structural.turnsPer100, 0)} extra rg turns per 100`)}
</div>
${kindTable()}
<p class="note">The medians are what the agent sees of one call, after its pipe (<code>| head</code>) and Bash's 30,000-character cap. rg's output is set against accio's answer to the same question. A grey bar to the left means rg came out shorter, for example when accio added the file's outline and rg did not.</p>
</section>

<section>
<h2>By repository</h2>
${repoTable()}
</section>

${idea ? `<section>
<h2>idea: an estimate without a replay</h2>
<p class="note">idea was not replayed: rg over 280k files takes about a minute and loads the machine, and agents do not search that way. Here each command's mean from accio and branch-deck is multiplied by idea's ${nf(idea.calls)} calls, minus accio's costs in idea's sessions (the rules in ${nf(idea.cost.rules.requests)} requests, ${nf(idea.cost.errors)} failed calls). It is an estimate, not a measurement: idea's answers are larger, and rg there is noisier.</p>
<div class="tiles">
${tile('Fewer tokens in context', `${span2(idea.net.tokHead, idea.net.tok, ftok)}`, 'net, estimate')}
${tile('Context re-reads avoided', `${span2(idea.net.rereadHead, idea.net.reread, ftok)}`, 'net, estimate')}
${tile('Time', `${span2(idea.net.msLow, idea.net.ms, fdur)}`, 'net, estimate')}
</div>
</section>` : ''}

<section>
<h2>accio's own costs</h2>
${costTable()}
</section>

<section>
<h2>One example per command</h2>
<p class="note">A call with its command's typical saving: what accio showed and what rg would have shown.</p>
${examples.map(exampleBlock).join('\n')}
</section>

<section>
<h2>What this estimate does not say</h2>
<ul>
<li><b>It is a saving per call, not per task.</b> In a controlled A/B (SWE-bench Pro, 40 tasks × 2, November 7) the agent with rg used 344k tokens per task and the agent with accio's guide 399k. The agent with accio asks more questions and pays for the guide in every request. A sum over calls does not predict a task's total; only paired runs show it.</li>
<li><b>The rg substitutes are a low bound of rg's cost.</b> The narrower search uses the directory of the file it missed, which the agent would know only by luck. The body read is exactly the lines accio showed. A file the text holds nowhere (an override, an alias) counts as one turn with no bytes. For <code>context</code> and <code>semantic</code>, rg searches for the identifiers of the question: an estimate.</li>
<li><b>The time of a search without accio comes from the agents' real greps, not the replay.</b> ${Object.entries(req.greps ?? {}).filter(([r]) => r in gaps).map(([r, g]) => `${r}: ${nf(g.n)} greps, median ${fdur(g.msP50)}, p90 ${fdur(g.msP90)}`).join('; ')}. An rg over the whole checkout would be slower, but agents do not search that way: they narrow a grep to a directory, and the time to find that directory sits in the extra turns.</li>
<li><b>Answer quality is not compared.</b> The only check is whether the agent sees the files of accio's answer. accio's mistakes after which the agent went to grep are taken off only as far as the calls failed.</li>
<li><b>The replay ran at today's HEAD, not at the session's commit.</b> Calls whose names have gone are skipped. Claude Code keeps sessions for 30 days, hence the start of the period.</li>
<li><b>Tokens here are o200k, not the provider's bill.</b> Bytes per token come from accio's tokens suite (accio ${BYTES_PER_TOKEN.accio}, rg ${BYTES_PER_TOKEN.rg}, source ${BYTES_PER_TOKEN.read}). rg's is higher, so the saving is understated. Prices are not counted: a context re-read costs less than a new token.</li>
</ul>
</section>

<details><summary>Method</summary>
<ul>
<li>search-bench step 1 collects accio calls from the session files in <code>~/.claude/projects</code>. A call's repository is the directory it ran in (<code>cd … &amp;&amp; accio</code>).</li>
<li>Sample: distinct calls per repository × command (${Object.entries(meta.perRepo).map(([r, n]) => `${r} ${n}`).join(', ')}; idea not replayed, see the estimate above), seed ${meta.seed}. Calls with <code>--project</code> or <code>--ref</code> are skipped, and so are those accio answers empty today.</li>
<li>accio runs with the agent's flags, scope and pipe. rg gets the same question: <code>locate</code> → <code>rg -n -S -F</code>; <code>symbol X</code> → a declaration <code>(class|fun|fn|…)\\s+X</code>; <code>references</code>, <code>trace</code>, <code>impact</code>, <code>tests</code> → <code>rg -w X</code>; <code>implementations</code> → <code>X</code> after <code>extends</code>, <code>implements</code>, <code>:</code> or in <code>impl X for</code>; <code>files</code> → <code>rg --files</code> filtered by name. accio's time is the median of ${meta.reps} runs.</li>
<li>Extra rg turns: when the visible output lacks one of accio's first five files, rg runs again in those files' directories; when the text holds such a file nowhere, one more turn. Source accio printed adds a Read unless the agent read that file anyway. <code>trace</code> and <code>impact</code> add a search per further level of the tree.</li>
<li>A model turn costs the median pause between a tool result and the next call in that repository's sessions (${repos.map(r => `${r} ${fdur(gaps[r])}`).join(', ')}) and one more read of the context. The context size is that of the first request after the call, median ${ftok(ctxMedian)}.</li>
<li>An answer stays in context until a compaction or the end of the session: the token saving is multiplied by the model requests after the call.</li>
<li>Scale: each stratum's mean × its calls (failed ones excluded), 90% interval by a bootstrap of ${opts.boot} resamples within strata. A stratum without a sample takes its command's mean.</li>
<li>accio's rules: the file's size × the model requests in ${nf(req.files)} session files of the period (experiments under <code>/private/tmp</code> excluded); written into the context once per context and per compaction.</li>
<li>Code: search-bench <code>16-savings.mjs</code>, <code>17-html-savings.mjs</code>, <code>lib/shell.mjs</code>. The page's numbers are in <code>index.numbers.json</code>.</li>
</ul>
</details>
</main></body></html>
`
writeFileSync(opts.out, html)
console.log(`wrote ${opts.out} (${(Buffer.byteLength(html) / 1024).toFixed(0)} KB); net: ${ftok(net.tok)} tokens, ${ftok(net.reread)} rereads, ${fdur(net.ms)}`)
