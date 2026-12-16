#!/usr/bin/env bun
// Step 18: the three server arms side by side: `fsp` (fsp-server) and `accio-fsp` (`accio fsp`) answer the same FSP
// requests, read by the same code (lib/fsp.mjs), so their difference is the engine's; `accio-serve` and `accio-fsp`
// run one engine, so their difference is the adapter's. Reads the data of steps 4, 5, 7 and 12.
//
// Usage: bun 18-arms.mjs --data data/<run> [--out report/compare-arms]
// Output: <out>.json (every number of the tables), <out>.md, <out>.html (the same tables, standalone).
//
// - Speed: per kind, per query the median of its timed runs (warm) or its warm-up run (cold: the first time the
//   server sees the query, after every earlier query), then p50 and p90 over the queries all three arms answered.
// - Build: from `initialize` to the ready index for the FSP arms (`indexReady`, else the ready status); `accio-serve`
//   serves the CLI's index (`accio-cold`, `accio index`) and restarts as `run-meta.serveReadyMs` (from `init` to the
//   first answer). Resident memory: idle, after a few queries, one and two worktrees.
// - Fresh: the time from the write to the first right answer of each probe, polled; `-mark` sends `highWaterMark`.
// - Answers: recall at limit 500 against the pooled truth of step 5, and `falseComplete` (complete claimed, a line of
//   the truth missed), over the queries every arm could run; the queries each arm could not run, apart.
import {existsSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {readJsonl} from './lib/jsonl.mjs'
import {median, quantile} from './lib/stats.mjs'
import {ARM_LABEL} from './lib/arms.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    data: {type: 'string', default: join(HERE, 'data')},
    out: {type: 'string', default: join(HERE, 'report/compare-arms')},
  },
})
const D = f => join(opts.data, f)
const read = f => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null)
const meta = read(D('run-meta-fsp.json'))
const build = read(D('build-fsp.json')) ?? {}
const fresh = read(D('fresh-fsp.json'))
const runs = await readJsonl(D('runs-fsp.jsonl'))
const grades = await readJsonl(D('grades-fsp.jsonl'))
const ARMS = ['fsp', 'accio-fsp', 'accio-serve']
for (const a of ARMS) if (!meta.tools.includes(a)) throw new Error(`the run has no ${a} arm (tools ${meta.tools.join(',')})`)
const KINDS = ['text', 'regex', 'file', 'symbol']

// --- speed
const bad = o => ['unsupported', 'error'].includes(o)
const gradeOf = new Map(runs.filter(r => r.pass === 'grade').map(r => [`${r.qid} ${r.tool}`, r]))
const passMs = new Map()
for (const r of runs) {
  if (r.pass !== 'timed' && r.pass !== 'warmup') continue
  const k = `${r.qid} ${r.tool} ${r.pass}`
  if (!passMs.has(k)) passMs.set(k, [])
  passMs.get(k).push(r.ms)
}
const ran = (qid, arm) => passMs.has(`${qid} ${arm} timed`) && !bad(gradeOf.get(`${qid} ${arm}`)?.outcome)
const speed = []
for (const kind of KINDS) {
  const qids = grades.filter(g => g.kind === kind).map(g => g.qid).filter(q => ARMS.every(a => ran(q, a)))
  const row = {kind, queries: qids.length}
  for (const pass of ['warmup', 'timed']) {
    for (const a of ARMS) {
      const v = qids.map(q => median(passMs.get(`${q} ${a} ${pass}`)))
      row[`${a} ${pass}`] = {p50: median(v), p90: quantile(v, 0.9)}
    }
  }
  speed.push(row)
}

// --- build, restart, memory
const readyMs = r => r?.indexReady?.[0]?.elapsedMs ?? r?.folderReadyMs ?? null
const B = k => build[k]
const buildRows = [
  {label: 'Cold build, s', fsp: readyMs(B('fsp-cold')) / 1000, 'accio-fsp': readyMs(B('accio-fsp-cold')) / 1000, 'accio-serve': B('accio-cold')?.wallMs / 1000,
    note: 'FSP arms: initialize to the ready index; accio-serve: `accio index`, the index it serves'},
  {label: 'Cold build, until no build runs, s', fsp: B('fsp-cold')?.symbolsReadyMs / 1000, 'accio-fsp': (B('accio-fsp-cold')?.builderDoneMs ?? readyMs(B('accio-fsp-cold'))) / 1000, 'accio-serve': B('accio-cold')?.wallMs / 1000,
    note: 'accio fsp builds in a detached `accio index` that may outlive the ready status; FSP: the symbol index ready'},
  {label: 'Cold build CPU, s', fsp: B('fsp-cold')?.cpuS, 'accio-fsp': B('accio-fsp-cold')?.cpuS, 'accio-serve': B('accio-cold') ? B('accio-cold').userS + B('accio-cold').sysS : null,
    note: 'rusage of /usr/bin/time -l, children included; accio fsp: sampled over every new accio process, its detached build included'},
  {label: 'Cold build peak RSS, GiB', fsp: B('fsp-cold')?.peakTreeRssKb / 2 ** 20, 'accio-fsp': B('accio-fsp-cold')?.peakTreeRssKb / 2 ** 20, 'accio-serve': B('accio-cold')?.peakTreeRssKb / 2 ** 20},
  {label: 'Index on disk, GiB', fsp: B('fsp-cold')?.dataDirBytes / 2 ** 30, 'accio-fsp': B('accio-fsp-cold')?.dataDirBytes / 2 ** 30, 'accio-serve': B('accio-cold')?.homeBytes / 2 ** 30,
    note: 'the whole store: accio keeps libraries, embeddings and history beside the same job'},
  {label: 'Restart, s', fsp: readyMs(B('fsp-hot')) / 1000, 'accio-fsp': readyMs(B('accio-fsp-hot')) / 1000, 'accio-serve': meta.serveReadyMs / 1000,
    note: 'a new process over the built index; accio-serve: init to the first answer (step 4)'},
  {label: 'Restart in the run, s', fsp: meta.fspReadyMs / 1000, 'accio-fsp': meta.fspArms?.['accio-fsp']?.readyMs / 1000, 'accio-serve': meta.serveReadyMs / 1000,
    note: 'step 4: start to the ready index, before the timed runs'},
  {label: 'Second worktree, s', fsp: readyMs(B('fsp-second')) / 1000, 'accio-fsp': readyMs(B('accio-fsp-second')) / 1000, 'accio-serve': B('accio-second')?.wallMs / 1000,
    note: 'FSP seeded by copyOf; accio from its shared tables'},
  {label: 'Resident, one worktree, GiB', fsp: B('fsp-resident')?.one.rssKb / 2 ** 20, 'accio-fsp': B('accio-fsp-resident')?.one.rssKb / 2 ** 20, 'accio-serve': B('accio-serve-resident')?.one.rssKb / 2 ** 20},
  {label: 'Resident, two worktrees, GiB', fsp: B('fsp-resident')?.two.rssKb / 2 ** 20, 'accio-fsp': B('accio-fsp-resident')?.two.rssKb / 2 ** 20, 'accio-serve': B('accio-serve-resident')?.two.rssKb / 2 ** 20,
    note: 'FSP arms: one process, two folders; accio-serve: a process per worktree'},
]

// --- freshness
const FRESH_TOOLS = ['fsp', 'fsp-mark', 'accio-fsp', 'accio-fsp-mark', 'accio-serve', 'accio-serve-changed']
const freshRows = []
const moveRows = []
if (fresh) {
  for (const r of fresh.runs.filter(r => r.scenario !== 'move' && FRESH_TOOLS.includes(r.tool))) {
    for (const p of r.probes) freshRows.push({scenario: r.scenario, kind: p.kind, tool: r.tool, ms: p.correctAtMs, stale: !!p.stale, firstWrong: !p.first.ok, attempts: p.attempts})
  }
  for (const r of fresh.runs.filter(r => r.scenario === 'move' && ARMS.includes(r.tool))) {
    for (const [i, l] of r.legs.entries()) {
      moveRows.push({tool: r.tool, leg: i === 0 ? `to ${fresh.move.spec}` : 'back to HEAD', checkoutMs: l.checkoutMs,
        appearsMs: l.probes.find(p => p.present)?.correctAtMs ?? null, disappearsMs: l.probes.find(p => p.absent)?.correctAtMs ?? null,
        stale: l.probes.some(p => p.stale), readyMs: l.readyMs, peakRssKb: l.peakRssKb})
    }
  }
}

// --- answers
const both = grades.filter(g => KINDS.includes(g.kind) && ARMS.every(a => g.tools?.[a]))
const could = both.filter(g => ARMS.every(a => !bad(g.tools[a].outcome)))
const avg = v => {
  const x = v.filter(y => y != null)
  return x.length ? x.reduce((a, b) => a + b, 0) / x.length : null
}
const answerRows = []
for (const [label, ks] of [['text and regex', ['text', 'regex']], ['file', ['file']], ['symbol', ['symbol']]]) {
  const v = could.filter(g => ks.includes(g.kind) && !g.ungraded)
  const row = {label, queries: v.length}
  for (const a of ARMS) {
    row[a] = {
      recall: avg(v.map(g => g.tools[a].grade?.recall)),
      falseComplete: v.filter(g => g.tools[a].falseComplete).length,
      couldNotRun: both.filter(g => ks.includes(g.kind) && bad(g.tools[a].outcome)).length,
    }
  }
  answerRows.push(row)
}
// The queries where the two FSP arms disagree on recall, and those where an arm claimed complete and missed lines.
const disagree = could.filter(g => g.tools.fsp.grade?.recall != null && g.tools['accio-fsp'].grade?.recall != null && Math.abs(g.tools.fsp.grade.recall - g.tools['accio-fsp'].grade.recall) > 1e-9)
  .map(g => ({qid: g.qid, kind: g.kind, q: g.q, scopes: g.scopes, truth: g.truth, fsp: g.tools.fsp.grade.recall, 'accio-fsp': g.tools['accio-fsp'].grade.recall, 'accio-serve': g.tools['accio-serve'].grade?.recall,
    accioFspMissed: g.tools['accio-fsp'].missed, fspMissed: g.tools.fsp.missed}))
const falseCompletes = both.flatMap(g => ARMS.filter(a => g.tools[a].falseComplete).map(a => ({qid: g.qid, arm: a, kind: g.kind, q: g.q, scopes: g.scopes, missedCount: g.tools[a].missedCount, missed: g.tools[a].missed})))
const failures = both.flatMap(g => ARMS.filter(a => bad(g.tools[a].outcome)).map(a => ({qid: g.qid, arm: a, kind: g.kind, q: g.q, outcome: g.tools[a].outcome, error: g.tools[a].error})))

const versions = {accio: meta.accioVersion, accioFsp: meta.fspArms?.['accio-fsp']?.version, fsp: meta.fspVersion, head: meta.head, machine: meta.machine, startedAt: meta.startedAt, finishedAt: meta.finishedAt}
const loads = runs.filter(r => r.pass === 'done').map(r => r.load)
const out = {versions, load: {p50: median(loads), max: loads.length ? Math.max(...loads) : null}, speed, build: buildRows, fresh: freshRows, move: moveRows, answers: answerRows, disagree, falseCompletes, failures}
writeFileSync(`${opts.out}.json`, JSON.stringify(out, null, 1))

// --- tables
const fms = v => (v == null ? '–' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : v >= 10 ? `${v.toFixed(0)} ms` : `${v.toFixed(1)} ms`)
const f2 = v => (v == null || Number.isNaN(v) ? '–' : v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2))
const pc = v => (v == null ? '–' : `${(100 * v).toFixed(1)}%`)
const rx = (a, b) => (a == null || b == null || !b ? '–' : `${(a / b).toFixed(2)}×`)
const tables = []
const speedHead = ['kind', 'queries', ...ARMS.flatMap(a => [`${ARM_LABEL[a]} p50`, `${ARM_LABEL[a]} p90`]), 'fsp / accio-fsp p50', 'accio-serve / accio-fsp p50']
for (const [pass, title] of [['timed', 'Speed, warm (median of the timed runs per query)'], ['warmup', 'Speed, cold (the first request of each query)']]) {
  tables.push({title, head: speedHead, rows: speed.map(r => [r.kind, r.queries, ...ARMS.flatMap(a => [fms(r[`${a} ${pass}`].p50), fms(r[`${a} ${pass}`].p90)]),
    rx(r[`fsp ${pass}`].p50, r[`accio-fsp ${pass}`].p50), rx(r[`accio-serve ${pass}`].p50, r[`accio-fsp ${pass}`].p50)])})
}
tables.push({title: 'Build, restart, memory', head: ['', ...ARMS.map(a => ARM_LABEL[a]), 'note'], rows: buildRows.map(r => [r.label, ...ARMS.map(a => f2(r[a])), r.note ?? ''])})
if (freshRows.length) {
  const cell = (sc, kind, t) => {
    const r = freshRows.find(x => x.scenario === sc && x.kind === kind && x.tool === t)
    return r ? (r.stale ? 'stale' : fms(r.ms)) : '–'
  }
  const probes = [...new Set(freshRows.map(r => `${r.scenario} ${r.kind}`))]
  tables.push({title: `Freshness after a write (stale: still wrong after ${fms(fresh.waitMs)})`, head: ['change, probe', ...FRESH_TOOLS], rows: probes.map(p => [p, ...FRESH_TOOLS.map(t => cell(...p.split(' '), t))])})
}
if (moveRows.length) {
  tables.push({title: `Checkout moved ${fresh.move.spec}, ${fresh.move.changedFiles} files (times from the end of git checkout)`, head: ['arm', 'leg', 'git checkout', 'new file found', 'old file gone', 'ready', 'peak RSS, GiB'],
    rows: moveRows.map(r => [ARM_LABEL[r.tool], r.leg, fms(r.checkoutMs), r.appearsMs == null ? 'stale' : fms(r.appearsMs), r.disappearsMs == null ? 'stale' : fms(r.disappearsMs), fms(r.readyMs), f2(r.peakRssKb / 2 ** 20)])})
}
tables.push({title: 'Answers: recall at limit 500, false complete, queries it could not run', head: ['kind', 'queries all ran', ...ARMS.flatMap(a => [`${ARM_LABEL[a]} recall`, `${ARM_LABEL[a]} false complete`, `${ARM_LABEL[a]} could not run`])],
  rows: answerRows.map(r => [r.label, r.queries, ...ARMS.flatMap(a => [pc(r[a].recall), r[a].falseComplete, r[a].couldNotRun])])})
const q = s => '`' + String(s).replaceAll('`', "'").slice(0, 90) + '`'
tables.push({title: 'Where fsp and accio fsp disagree on recall', head: ['qid', 'kind', 'query', 'truth', 'fsp', 'accio fsp', 'accio serve'],
  rows: disagree.map(d => [d.qid, d.kind, q(d.q) + (d.scopes?.length ? ' in ' + q(d.scopes.join(' ')) : ''), d.truth, pc(d.fsp), pc(d['accio-fsp']), pc(d['accio-serve'])])})
tables.push({title: 'False complete', head: ['qid', 'arm', 'kind', 'query', 'missed', 'first missed'], rows: falseCompletes.map(d => [d.qid, d.arm, d.kind, q(d.q), d.missedCount, q(d.missed?.[0] ?? '')])})
tables.push({title: 'Could not run', head: ['qid', 'arm', 'kind', 'query', 'outcome', 'error'], rows: failures.map(d => [d.qid, d.arm, d.kind, q(d.q), d.outcome, q(d.error ?? '')])})

const lede = `Ultimate at \`${versions.head?.slice(0, 10)}\`; ${versions.accio}; ${versions.fsp}; ${versions.machine?.cpu ?? ''} ${versions.machine?.cores ?? ''} cores; load p50 ${out.load.p50?.toFixed(1) ?? '–'}, max ${out.load.max?.toFixed(1) ?? '–'}; ${meta.startedAt} to ${meta.finishedAt ?? '(not finished)'}.`
const mdTable = t => [`### ${t.title}`, '', `| ${t.head.join(' | ')} |`, `|${t.head.map(() => '---').join('|')}|`, ...t.rows.map(r => `| ${r.map(c => String(c).replaceAll('|', '\\|')).join(' | ')} |`), ''].join('\n')
writeFileSync(`${opts.out}.md`, ['# fsp, accio fsp, accio serve', '', lede, '', ...tables.map(mdTable)].join('\n'))

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c])
const htmlCell = c => esc(c).replace(/`([^`]*)`/g, '<code>$1</code>')
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Three FSP arms</title>
<style>
:root{--bg:#fff;--fg:#1d1d1f;--muted:#6b6b70;--line:#e3e3e8;--head:#f5f5f7}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#161618;--fg:#ececf0;--muted:#a0a0a8;--line:#2e2e33;--head:#202024}}
:root[data-theme="dark"]{--bg:#161618;--fg:#ececf0;--muted:#a0a0a8;--line:#2e2e33;--head:#202024}
body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif;margin:0 auto;max-width:1200px;padding:16px}
.wrap{overflow-x:auto}table{border-collapse:collapse;margin:8px 0 24px;font-variant-numeric:tabular-nums}
th,td{border-bottom:1px solid var(--line);padding:4px 8px;text-align:right;white-space:nowrap}th{background:var(--head)}
td:first-child,th:first-child{text-align:left}td:last-child{white-space:normal;color:var(--muted);text-align:left}p{color:var(--muted)}
code{font-size:12px}
</style></head><body><h1>fsp, accio fsp, accio serve</h1><p>${htmlCell(lede)}</p>
${tables.map(t => `<h2>${esc(t.title)}</h2><div class="wrap"><table><thead><tr>${t.head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${t.rows.map(r => `<tr>${r.map(c => `<td>${htmlCell(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`).join('\n')}
</body></html>`
writeFileSync(`${opts.out}.html`, html)
console.log(`${opts.out}.{json,md,html}: ${speed.map(r => `${r.kind} ${r.queries}`).join(', ')} queries; ${disagree.length} recall disagreements, ${falseCompletes.length} false complete`)
