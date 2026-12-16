#!/usr/bin/env bun
// Step 8: the FSP × accio report as one standalone HTML document (for artifacts.labs.jb.gg).
// Reads data/build-fsp.json (step 7), data/grades-fsp.jsonl and data/run-meta-fsp.json (steps 4–5), data/runs-fsp.jsonl,
// data/coverage-fsp.json (step 10), data/structure-fsp.json (step 9), data/accio-floor-fsp.json and data/accio-libs-fsp.json (step 11).
// Output: report/compare-fsp.html. The charts are static SVG; a small script adds the hover and focus tooltip.
import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {readJsonl} from './lib/jsonl.mjs'
import {median, quantile} from './lib/stats.mjs'
import {jobTables, partBytes} from './lib/disk.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    build: {type: 'string', default: join(HERE, 'data/build-fsp.json')},
    grades: {type: 'string', default: join(HERE, 'data/grades-fsp.jsonl')},
    meta: {type: 'string', default: join(HERE, 'data/run-meta-fsp.json')},
    runs: {type: 'string', default: join(HERE, 'data/runs-fsp.jsonl')},
    floor: {type: 'string', default: join(HERE, 'data/accio-floor-fsp.json')},
    libs: {type: 'string', default: join(HERE, 'data/accio-libs-fsp.json')},
    coverage: {type: 'string', default: join(HERE, 'data/coverage-fsp.json')},
    structure: {type: 'string', default: join(HERE, 'data/structure-fsp.json')},
    universe: {type: 'string', default: join(HERE, 'data/universe-fsp.txt')},
    // Optional: a section is drawn only when its data exists.
    fresh: {type: 'string', default: join(HERE, 'data/fresh-fsp.json')},
    'libs-probes': {type: 'string', default: join(HERE, 'data/libs-fsp.json')},
    capabilities: {type: 'string', default: join(HERE, 'data/capabilities-fsp.json')},
    out: {type: 'string', default: join(HERE, 'report/compare-fsp.html')},
  },
})
const read = p => JSON.parse(readFileSync(p, 'utf8'))
const readIf = p => (existsSync(p) ? read(p) : null)
const B = read(opts.build)
const grades = await readJsonl(opts.grades)
const meta = read(opts.meta)
const runs = await readJsonl(opts.runs)
const floor = existsSync(opts.floor) ? read(opts.floor) : null
const cov = read(opts.coverage)
const structure = read(opts.structure)
const UNIVERSE = readFileSync(opts.universe, 'utf8').split('\n').filter(Boolean).length
const fresh = readIf(opts.fresh)
// This page is FSP against accio; `accio fsp`, a third arm, has its tables in 18-arms.mjs.
if (fresh) fresh.runs = fresh.runs.filter(r => !r.tool.startsWith('accio-fsp'))
const libProbes = readIf(opts['libs-probes'])
const caps = readIf(opts.capabilities)
const REPS = Math.max(...runs.filter(r => r.pass === 'timed').map(r => r.rep))
const hasServe = grades.some(g => g.tools?.['accio-serve'])

// --- formatting
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c])
const num = n => (n == null ? '–' : Math.round(n).toLocaleString('en-US'))
const pc = v => (v == null ? '–' : `${Math.round(100 * v)}%`)
const fms = v => (v == null ? '–' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : v >= 10 ? `${v.toFixed(0)} ms` : `${v.toFixed(1)} ms`)
const fsec = v => (v == null ? '–' : `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} s`)
const fbytes = b => (b == null ? '–' : b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)} GiB` : `${Math.max(1, Math.round(b / 2 ** 20))} MiB`)
const fsmall = b => (b == null ? '–' : b >= 1024 ? `${(b / 1024).toFixed(1)} KiB` : `${Math.round(b)} B`)
const ratio = (a, b) => (a >= b ? a / b : b / a)
const fx = r => (r >= 10 ? `${r.toFixed(0)}×` : `${r.toFixed(1)}×`)
const tl = (g, t) => g.tools?.[t]
const KIND = {text: 'Text', regex: 'Regex', file: 'File name', symbol: 'Symbol'}
const kinds = ['text', 'regex', 'file', 'symbol']

// --- the numbers
const AC = B['accio-cold']
const FC = B['fsp-cold']
const readyMs = r => r?.indexReady?.[0]?.elapsedMs ?? r?.folderReadyMs
const accioFiles = Number(/files\s+(\d+)/.exec(AC.stats)?.[1])
// The text `stats` kept in build-fsp.json cuts the library list; the count comes from `accio stats --format json`.
const accioLibs = read(opts.libs).libraries
const libFiles = accioFiles - UNIVERSE
const fspFiles = FC.status?.folders?.[0]?.files
const fspDense = FC.capabilities?.semanticSearchProvider?.dense
// The index on disk by what it does (`parts` and `sizes`, step 7, lib/disk.mjs): the part of accio's index that does
// what FSP does, set against the whole of FSP's, and what only accio keeps, each a block of its own.
const AP = AC.parts
const FP = FC.parts
const SRC = AC.checkout ?? FC.checkout
const hasParts = !!(AP && FP && SRC)
const fspAll = partBytes(FP)
const JT = hasParts ? jobTables(AC) : {rows: [], unplaced: []}
const jobBytes = job => JT.rows.filter(x => x.job === job).reduce((a, x) => a + x.bytes, 0)
// Without the meter the checkout's records (search and code graph together) count to the same job: against accio.
const split = !JT.rows.some(x => x.job === 'records')
const SAME = {id: 'same', name: 'Same job as FSP', v: jobBytes('same') + jobBytes('records'), source: true,
  what: split ? 'Text, regex, file-name and symbol search over the checkout, BM25 ranking, token tables of the files left out.' : 'Text, regex, file-name and symbol search, BM25, and the code graph: this accio has no stats --sizes to tell them apart.',
  rows: JT.rows.filter(x => x.job === 'same' || x.job === 'records')}
const ONLY = {
  embeddings: {name: 'Embeddings', source: true, what: `Semantic search: a question in words finds code that shares none of them.${fspDense === false ? ' FSP ranks by BM25 alone (no model).' : ''}`},
  libraries: {name: 'Libraries', source: false, what: `The ${accioLibs.toLocaleString('en-US')} libraries of the build: a library type lands on its declaration, not on its uses.`},
  structure: {name: 'Code graph', source: true, what: 'Imports, supertypes, signatures and occurrences: references, call paths, implementations, tests, impact, unused code.'},
  history: {name: 'History', source: true, what: 'The commit corpus: semantic search ranks files by the commits that touched the words.'},
}
const MORE = Object.entries(ONLY).map(([id, p]) => ({id, ...p, v: jobBytes(id), rows: JT.rows.filter(x => x.job === id)})).filter(p => p.v > 0).sort((a, b) => b.v - a.v)
const ACCIO_ALL = SAME.v + MORE.reduce((a, p) => a + p.v, 0)
const MORE_SUM = ACCIO_ALL - SAME.v
const FSPP = {id: 'fsp', name: 'FSP, the whole index', v: fspAll, source: true, what: 'Text, regex, file-name and symbol search, BM25 ranking.',
  rows: Object.entries(FP ?? {}).filter(([, b]) => b > 0).map(([k, b]) => ({archive: k === 'other' ? 'data dir' : `${k}/`, table: {rocks: 'RocksDB store', paths: 'path table', other: 'other files'}[k] ?? k, bytes: b}))}
// The checkout's files in accio's count, from the build without libraries; without that build, the files of the
// checkout (the universe of the grading), said so on the row.
const nolibsFiles = Number(/files\s+(\d+)/.exec(B['accio-cold-nolibs']?.stats ?? '')?.[1]) || null
const checkoutFiles = nolibsFiles ?? UNIVERSE
const answered = t => t && t.ms != null && t.outcome !== 'unsupported' && t.outcome !== 'error'
const speed = kinds.map(k => {
  const v = grades.filter(g => g.kind === k && answered(tl(g, 'accio')) && answered(tl(g, 'fsp')))
  const a = v.map(g => tl(g, 'accio').ms)
  const f = v.map(g => tl(g, 'fsp').ms)
  return {k, n: v.length, v, accio: {p50: median(a), p90: quantile(a, 0.9)}, fsp: {p50: median(f), p90: quantile(f, 0.9)}}
})
const serveSpeed = kinds.map(k => {
  const v = grades.filter(g => g.kind === k && answered(tl(g, 'accio-serve')) && answered(tl(g, 'fsp')))
  return {k, n: v.length, serve: {p50: median(v.map(g => tl(g, 'accio-serve').ms))}, fsp: {p50: median(v.map(g => tl(g, 'fsp').ms))}}
})
const failed = t => grades.filter(g => ['unsupported', 'error'].includes(tl(g, t)?.outcome))
// Queries with files a tool leaves out by a documented default (5-grade, BY_DESIGN): graded for neither tool.
const byDesignQs = grades.filter(g => g.byDesign)
const accioMiss = grades.filter(g => (tl(g, 'accio')?.missedCount ?? 0) > 0)
const recallOf = (t, ks) => {
  const v = grades.filter(g => ks.includes(g.kind) && tl(g, 'accio') && tl(g, 'fsp') && !g.ungraded).map(g => tl(g, t)?.grade?.recall).filter(x => x != null)
  return v.reduce((a, b) => a + b, 0) / v.length
}
const loads = runs.filter(r => r.pass === 'done').map(r => r.load)
const loadP50 = median(loads)
const graded = grades.filter(g => tl(g, 'accio') && tl(g, 'fsp'))
const noRequest = cov.rows.filter(r => !['text', 'regex', 'file', 'symbol', 'semantic'].includes(r.kind)).reduce((a, r) => a + r.calls, 0)
const structFound = t => structure.filter(p => p[t].found).length

// Marks drawn by the page's script from one JSON block: queries once, then [x, qid, label] per dot, [state, qid, label] per cell.
const DATA = {q: Object.fromEntries(grades.map(g => [g.qid, String(g.q).replace(/\n/g, '⏎').slice(0, 70)])), lanes: {}, cells: {}}

// --- the scorecard rows, per tab: one metric per row, both tools on the row's own scale, the better one named.
// `label` is the row's name in report/compare-fsp.numbers.json (step 15 checks those), `title` its name on the
// Summary, `says` the phrase of the lede for whichever tool leads.
const pct = v => `${Math.round(100 * v)}%`
const WHOLE = {label: 'Whole index on disk', a: AC.homeBytes, f: FC.dataDirBytes, fmt: fbytes, better: 'lower',
  neutral: hasParts ? 'not like for like' : null, note: hasParts ? `accio’s holds ${fbytes(MORE_SUM)} that FSP has no counterpart for` : `accio also indexes ${accioLibs.toLocaleString('en-US')} libraries`}
const SAME_ROW = hasParts ? {label: 'Same job on disk', title: 'Index for the searches both run', a: SAME.v, f: fspAll, fmt: fbytes, better: 'lower', says: 'a smaller index for the searches both run',
  note: split ? 'the records, BM25 and token tables of the checkout' : 'with accio’s code graph: this accio has no stats --sizes'} : null
const ROWS = {
  disk: hasParts ? [
    {group: 'The same job, three measures', rows: [
      SAME_ROW,
      {label: 'Share of the source', a: SAME.v / SRC.bytes, f: fspAll / SRC.bytes, fmt: pct, better: 'lower', note: `of ${fbytes(SRC.bytes)} in ${num(SRC.files)} tracked files`},
      {label: 'Per indexed file', a: SAME.v / checkoutFiles, f: fspAll / fspFiles, fmt: fsmall, better: 'lower', note: nolibsFiles ? `accio indexes ${num(checkoutFiles)} files, FSP ${num(fspFiles)}` : `accio per file of the checkout (${num(checkoutFiles)}), FSP per file it indexes (${num(fspFiles)})`},
    ]},
    {group: 'Everything each keeps', rows: [WHOLE]},
  ] : [{group: 'Index on disk', rows: [WHOLE]}],
  build: [
    {group: 'Build the index', rows: [
      {label: 'Cold build', a: AC.wallMs / 1000, f: readyMs(FC) / 1000, fmt: fsec, better: 'lower', says: 'a faster cold build', note: `accio also indexes ${accioLibs.toLocaleString('en-US')} libraries`},
      {label: 'CPU time', a: (AC.userS + AC.sysS) / 60, f: FC.cpuS / 60, fmt: v => `${v.toFixed(1)} min`, better: 'lower'},
      {label: 'Peak memory while building', a: AC.peakTreeRssKb * 1024, f: FC.peakTreeRssKb * 1024, fmt: fbytes, better: 'lower', says: 'lower peak memory while building'},
      {label: 'Restart, nothing changed', a: B['accio-noop'].wallMs / 1000, f: readyMs(B['fsp-hot']) / 1000, fmt: fsec, better: 'lower', says: 'a faster restart'},
    ]},
    {group: 'Add a worktree', rows: [
      {label: 'Until it is served', says: 'a faster second worktree', a: B['accio-second'].wallMs / 1000, f: readyMs(B['fsp-second']) / 1000, fmt: fsec, better: 'lower', note: 'FSP seeded from the first worktree (copyOf)'},
      {label: 'Disk it adds', a: Math.max(0, B['accio-second'].homeBytes - B['accio-noop'].homeBytes), f: Math.max(0, B['fsp-second'].dataDirBytes - B['fsp-hot'].dataDirBytes), fmt: fbytes, better: 'lower', note: 'a home that shrinks (shared files) adds nothing'},
      {label: 'Memory, two worktrees open', a: B['accio-resident'].two.rssKb * 1024, f: B['fsp-resident'].two.rssKb * 1024, fmt: fbytes, better: 'lower', note: 'accio: one watcher each; FSP: one server'},
    ]},
    ...(B['accio-cold-nolibs'] ? [{group: 'Build the checkout alone (accio without libraries)', rows: [
      {label: 'Cold build, checkout only', a: B['accio-cold-nolibs'].wallMs / 1000, f: readyMs(FC) / 1000, fmt: fsec, better: 'lower', note: 'ACCIO_NO_LIBS=1: the files FSP indexes'},
      {label: 'Index on disk, checkout only', a: B['accio-cold-nolibs'].homeBytes, f: FC.dataDirBytes, fmt: fbytes, better: 'lower', note: 'the whole home: embeddings and history included'},
      {label: 'Peak memory, checkout only', a: B['accio-cold-nolibs'].peakTreeRssKb * 1024, f: FC.peakTreeRssKb * 1024, fmt: fbytes, better: 'lower'},
    ]}] : []),
  ],
  speed: [
    ...(hasServe ? [{group: 'Answer a search, server to server (median)', rows: serveSpeed.map(s => ({label: `${KIND[s.k]}, accio serve`, title: `${KIND[s.k]} search, median`, a: s.serve.p50, f: s.fsp.p50, fmt: fms, better: 'lower', says: `faster ${KIND[s.k].toLowerCase()} search server to server`, note: s.k === 'text' ? 'one accio serve process, as FSP is one server' : null}))
      .concat(B['accio-serve-resident'] ? [{label: 'Memory, two worktrees, accio serve', a: B['accio-serve-resident'].two.rssKb * 1024, f: B['fsp-resident'].two.rssKb * 1024, fmt: fbytes, better: 'lower'}] : [])}] : []),
    {group: 'Answer a search (median)', rows: speed.map(s => ({label: KIND[s.k], title: `${KIND[s.k]} search, median`, a: s.accio.p50, f: s.fsp.p50, fmt: fms, better: 'lower', says: hasServe ? null : `faster ${KIND[s.k].toLowerCase()} search`, note: s.k === 'text' ? 'accio as an agent runs it: a process per query' : null}))},
  ],
  answers: [
    {group: 'Answers', rows: [
      {label: 'Text and regex recall', a: recallOf('accio', ['text', 'regex']), f: recallOf('fsp', ['text', 'regex']), fmt: pc, better: 'higher', max: 1, says: 'a higher text recall', note: byDesignQs.length ? `OpenSpec’s archive, which accio leaves out by design, counts for neither (${byDesignQs.length} queries)` : null},
      {label: 'File name recall', a: recallOf('accio', ['file']), f: recallOf('fsp', ['file']), fmt: pc, better: 'higher', max: 1},
      {label: 'Queries it could run', a: graded.length - failed('accio').length, f: graded.length - failed('fsp').length, fmt: v => `${v} of ${graded.length}`, better: 'higher', max: graded.length},
      {label: 'Declarations outside code found', a: structFound('accio'), f: structFound('fspSymbol'), fmt: v => `${v} of ${structure.length}`, better: 'higher', max: structure.length, says: 'more declarations found outside source code', note: 'registry keys, extension points, actions, Bazel'},
    ]},
  ],
}
const rowOf = label => Object.values(ROWS).flatMap(gs => gs.flatMap(g => g.rows)).find(r => r.label === label)
// When files change (step 12): the time from a write to the first right text answer, the accio CLI against FSP's
// server polled as a client would without a high water mark; then the checkout moved, until a file only the old tree
// has is found. A probe still wrong at the end of the wait shows as stale at the wait.
const FRESH_ROWS = (() => {
  if (!fresh) return []
  const probe = (scenario, tool) => {
    const ps = fresh.runs.find(r => r.scenario === scenario && r.tool === tool)?.probes
    return ps?.find(p => p.kind === 'text') ?? ps?.[0]
  }
  const ms = p => (p == null ? null : p.stale || p.correctAtMs == null ? fresh.waitMs : Math.min(p.correctAtMs, fresh.waitMs))
  const isStale = p => p != null && (p.stale || p.correctAtMs == null || p.correctAtMs > fresh.waitMs)
  const stale = (pa, pf) => ({staleA: isStale(pa), staleF: isStale(pf)})
  const fmtF = v => (v >= fresh.waitMs ? `stale after ${fms(fresh.waitMs)}` : fms(v))
  const NAME = {edit: 'A function added to a file', add: 'A new file', delete: 'A file deleted'}
  const rows = Object.entries(NAME).map(([sc, label]) => ({label: `${label}: until text search is right`, title: label, a: ms(probe(sc, 'accio')), f: ms(probe(sc, 'fsp')), ...stale(probe(sc, 'accio'), probe(sc, 'fsp')), fmt: fmtF, better: 'lower'}))
  // A move has a wait of its own (`moveWaitMs`, an hour): the 30 s of a single file would call a slow but right move stale.
  const moveWait = fresh.moveWaitMs ?? fresh.waitMs
  const msMove = p => (p == null ? null : p.stale || p.correctAtMs == null ? moveWait : Math.min(p.correctAtMs, moveWait))
  const staleMove = p => p != null && (p.stale || p.correctAtMs == null || p.correctAtMs > moveWait)
  const move = t => fresh.runs.find(r => r.scenario === 'move' && r.tool === t)?.legs?.[0]?.probes?.[0]
  if (fresh.move) rows.push({label: 'Checkout moved: until an old file is found', title: `Checkout moved ${fresh.move.spec}`, note: `${num(fresh.move.changedFiles)} files change; from the end of git checkout`, a: msMove(move('accio')), f: msMove(move('fsp')), staleA: staleMove(move('accio')), staleF: staleMove(move('fsp')), fmt: v => (v >= moveWait ? 'stale' : fsec(v / 1000)), better: 'lower', says: 'a faster answer after a checkout move'})
  return rows.filter(r => r.a != null && r.f != null)
})()
if (FRESH_ROWS.length) ROWS.build.push({group: 'When files change', rows: FRESH_ROWS})
// Declarations in libraries (step 13): FSP indexes the search folders, so its count is what it found in the checkout's
// libraries: none.
const LIB_ROW = libProbes ? {label: 'Library declarations found', a: libProbes.probes.filter(p => p.accio.first).length, f: 0, fmt: v => `${v} of ${libProbes.probes.length}`, better: 'higher', max: libProbes.probes.length,
  says: 'search in the libraries of the build', note: `names agents asked about, declared in the ${accioLibs.toLocaleString('en-US')} libraries`} : null
if (LIB_ROW) ROWS.answers.push({group: 'Libraries', rows: [LIB_ROW]})
// The Summary: the measures a reader needs, each tool's leads among them; the sections below hold the rest.
const SUMMARY = [
  {group: 'Index on disk', href: '#disk', rows: [SAME_ROW ?? WHOLE]},
  {group: 'Build the index', href: '#build', rows: ['Cold build', 'Peak memory while building', 'Restart, nothing changed'].map(rowOf)},
  {group: 'Add a worktree', href: '#build', rows: ['Until it is served', 'Disk it adds'].map(rowOf)},
  ...(FRESH_ROWS.length ? [{group: 'When files change', href: '#fresh', rows: FRESH_ROWS}] : []),
  ...(hasServe ? [{group: 'Speed server to server: one accio serve process', href: '#speed', rows: ['Text, accio serve', 'Symbol, accio serve'].map(rowOf)}] : []),
  {group: 'Speed as an agent runs it: a process per query', href: '#speed', rows: ['Text', 'Symbol'].map(rowOf)},
  {group: 'Answers', href: '#answers', rows: ['Text and regex recall', 'Declarations outside code found', ...(LIB_ROW ? ['Library declarations found'] : [])].map(rowOf)},
]

// Who leads a row, by how much: null when even (5% of the larger value, half a point of a share).
function lead(r) {
  if (r.neutral) return null
  // A tool still wrong at the end of the wait has no time to divide by: the other leads, by that.
  if (r.staleA || r.staleF) return r.staleA && r.staleF ? null : {win: r.staleA ? 'fsp' : 'accio', by: `${r.staleA ? 'accio' : 'FSP'} stale`}
  const max = r.max ?? Math.max(r.a, r.f)
  if (Math.abs(r.a - r.f) <= (r.max ? 0.005 * r.max : 0.05 * max)) return null
  const win = (r.better === 'lower') === (r.a < r.f) ? 'accio' : 'fsp'
  const by = r.better === 'lower' ? (Math.min(r.a, r.f) > 0 ? fx(ratio(r.a, r.f)) : `${r.fmt(Math.abs(r.a - r.f))} less`) : r.max === 1 ? `+${Math.round(100 * Math.abs(r.a - r.f))} pt` : `+${Math.abs(r.a - r.f)}`
  return {win, by}
}
// The lede: each tool's leads among the Summary's rows, in the words of each row.
const ledeText = (() => {
  const says = t => SUMMARY.flatMap(g => g.rows).filter(r => r.says && lead(r)?.win === t).map(r => `<b>${esc(r.says)}</b>`)
  const list = v => (v.length < 2 ? v.join('') : `${v.slice(0, -1).join(', ')} and ${v.at(-1)}`)
  const [a, f] = [says('accio'), says('fsp')]
  const parts = [a.length ? `accio has ${list(a)}` : null, f.length ? `FSP has ${list(f)}` : null].filter(Boolean)
  const more = hasParts ? ` accio’s index holds ${fbytes(MORE_SUM)} more for what FSP has no request for, asked in ${pct(noRequest / cov.total)} of the agents’ calls here.` : ''
  return `On one checkout of the IntelliJ monorepo, ${parts.join('; ')}.${more}`
})()

function scoreRows(groups, {head = 'Better'} = {}) {
  const W = 300 // bar track width in px of the SVG
  const rows = []
  for (const grp of groups) {
    rows.push(`<tr class="grp"><th colspan="3" scope="colgroup">${grp.href ? `<a href="${grp.href}">${esc(grp.group)}<span aria-hidden="true"> →</span></a>` : esc(grp.group)}</th></tr>`)
    for (const r of grp.rows) {
      const max = r.max ?? Math.max(r.a, r.f)
      const l = lead(r)
      const chip = r.neutral ? `<span class="chip even">${esc(r.neutral)}</span>` : !l ? '<span class="chip even">even</span>'
        : `<span class="chip"><span class="key k-${l.win}"></span>${l.win === 'accio' ? 'accio' : 'FSP'} <b>${l.by}</b></span>`
      const name = (groups === SUMMARY && r.title) || r.label
      const bar = (t, v, y) => {
        const w = Math.max(2, (v / max) * W)
        const tip = `${t === 'accio' ? 'accio' : 'FSP'} · ${name}: ${r.fmt(v)}`
        return `<g class="hit" tabindex="0" data-tip="${esc(tip)}"><rect x="0" y="${y - 6}" width="${W + 90}" height="14" fill="transparent"/>
          <path class="b-${t}" d="M0 ${y - 5}h${Math.max(0, w - 4)}a4 4 0 0 1 4 4v2a4 4 0 0 1 -4 4h-${Math.max(0, w - 4)}z"/>
          <text x="${w + 6}" y="${y + 4}" class="val">${esc(r.fmt(v))}</text></g>`
      }
      rows.push(`<tr><th scope="row">${esc(name)}${r.note ? `<span class="sub">${esc(r.note)}</span>` : ''}</th>
        <td class="bars"><svg viewBox="0 0 ${W + 90} 30" class="pair-svg" role="img" aria-label="${esc(`${name}: accio ${r.fmt(r.a)}, FSP ${r.fmt(r.f)}`)}">${bar('accio', r.a, 8)}${bar('fsp', r.f, 22)}</svg></td>
        <td class="win">${chip}</td></tr>`)
    }
  }
  return `<div class="tw score"><table><thead><tr><th>What it costs or does</th><th><span class="lg"><span class="key k-accio"></span>accio</span> <span class="lg"><span class="key k-fsp"></span>FSP</span></th><th>${esc(head)}</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`
}

// --- the index on disk: two bars on one scale, accio's same job first, then what only accio keeps (HTML blocks, so
// the text keeps its size at any width). The axis ends on the first even GiB past the longer bar.
const GiB = 2 ** 30
const gib = b => { const v = b / GiB; return `${v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2)} GiB` }
const DOMAIN = Math.max(2, 2 * Math.ceil(Math.max(ACCIO_ALL, fspAll, 1) / GiB / 2)) * GiB
const TICK = DOMAIN / GiB <= 8 ? 2 : DOMAIN / GiB <= 16 ? 4 : 10
const Wp = v => `${(100 * v / DOMAIN).toFixed(3)}%`
// A value is printed inside a block only where it fits: about 7 px a character plus 14 px of padding, at the plot
// width of a desktop (700 px) and of a phone (336 px).
const fits = (v, label, plot) => (v / DOMAIN) * plot >= label.length * 7 + 14
const inLabel = (v, label) => (fits(v, label, 336) ? `<span>${esc(label)}</span>` : fits(v, label, 700) ? `<span class="wide-only">${esc(label)}</span>` : '')
function diskChart() {
  let x = SAME.v
  const more = MORE.map(p => {
    const tip = `${p.name} · ${gib(p.v)} · ${pct(p.v / ACCIO_ALL)} of accio’s index. ${p.what} Only accio keeps it.`
    const blk = `<a class="s s-more hit" href="#disk-${p.id}" style="width:${Wp(p.v)}" data-tip="${esc(tip)}">${inLabel(p.v, (p.v / GiB).toFixed(p.v < GiB ? 2 : 1))}</a>`
    const n = `<span style="left:${Wp(x)}">${esc(p.name)}</span>`
    x += p.v
    return {blk, n}
  })
  const ticks = Array.from({length: Math.round(DOMAIN / GiB / TICK) + 1}, (_, i) => i * TICK)
  return `<div class="disk" role="img" aria-label="${esc(`Index on disk. accio ${gib(ACCIO_ALL)}: ${gib(SAME.v)} for the same job as FSP, then ${MORE.map(p => `${p.name.toLowerCase()} ${gib(p.v)}`).join(', ')}. FSP ${gib(fspAll)}.`)}">
    <div class="d-grid" aria-hidden="true">${ticks.map(t => `<i style="left:${Wp(t * GiB)}"></i>`).join('')}</div>
    <div class="d-name d-an"><b><span class="key k-accio"></span>accio</b><span>${gib(ACCIO_ALL)} in all</span></div>
    <div class="d-brk">
      <span class="brk" style="left:0;width:calc(${Wp(SAME.v)} - 2px)"><em>Same job as FSP</em></span>
      ${MORE_SUM > 0 ? `<span class="brk" style="left:${Wp(SAME.v)};width:calc(${Wp(MORE_SUM)} - 2px)"><em>Only accio · ${gib(MORE_SUM)}</em></span>` : ''}
    </div>
    <div class="d-bar d-abar">
      <a class="s s-accio hit" href="#disk-same" style="width:${Wp(SAME.v)}" data-tip="${esc(`accio, the same job as FSP · ${gib(SAME.v)} · ${pct(SAME.v / ACCIO_ALL)} of accio’s index, ${pct(SAME.v / SRC.bytes)} of the source. ${SAME.what}`)}">${inLabel(SAME.v, gib(SAME.v))}</a>
      ${more.map(m => m.blk).join('')}
    </div>
    <div class="d-names" aria-hidden="true">${more.map(m => m.n).join('')}</div>
    <div class="d-name d-fn"><b><span class="key k-fsp"></span>FSP</b><span>${gib(fspAll)} in all</span></div>
    <div class="d-bar d-fbar">
      <a class="s s-fsp hit" href="#disk-fsp" style="width:${Wp(fspAll)}" data-tip="${esc(`FSP, the whole index · ${gib(fspAll)} · ${pct(fspAll / SRC.bytes)} of the source. ${FSPP.rows.map(r => `${r.table} ${gib(r.bytes)}`).join(', ')}.`)}">${inLabel(fspAll, gib(fspAll))}</a>
    </div>
    <div class="d-axis" aria-hidden="true">${ticks.map((t, i) => `<span style="left:${Wp(t * GiB)}">${t}${i === ticks.length - 1 ? ' GiB' : ''}</span>`).join('')}</div>
  </div>`
}
// What only accio keeps: the legend of the muted blocks and the table view of the chart, a line each.
function partsList() {
  let x = SAME.v
  return `<ul class="parts">${MORE.map(p => {
    const li = `<li><a href="#disk-${p.id}">
      <span class="loc" aria-hidden="true"><i style="margin-left:${(100 * x / ACCIO_ALL).toFixed(2)}%;width:${(100 * p.v / ACCIO_ALL).toFixed(2)}%"></i></span>
      <span class="p-head"><b>${esc(p.name)}</b><span class="p-v">${gib(p.v)}</span></span>
      <span class="p-s">${pct(p.v / ACCIO_ALL)} of accio’s index</span>
      <span class="p-what">${esc(p.what)}</span></a></li>`
    x += p.v
    return li
  }).join('')}</ul>`
}
// The detail: one line per block of the chart on the chart's scale, each opening to its tables, largest first; a
// part's ten largest tables of at least 2% of it are a row each, the rest one row.
function diskDetail() {
  let x = 0
  const tables = p => {
    const rows = [...p.rows].sort((a, b) => b.bytes - a.bytes)
    const big = rows.filter(r => r.bytes >= 0.02 * p.v).slice(0, 10)
    const rest = rows.filter(r => !big.includes(r))
    const restB = rest.reduce((a, r) => a + r.bytes, 0)
    const tr = (archive, table, b) => `<tr><td>${esc(archive)}</td><th scope="row">${/\s/.test(table) ? esc(table) : `<code>${esc(table)}</code>`}</th><td class="r">${fbytes(b)}</td><td class="r">${pct(b / p.v)}</td></tr>`
    return big.map(r => tr(r.archive, r.table, r.bytes)).join('') + (rest.length ? tr('', `${rest.length} smaller tables`, restB) : '')
  }
  const row = (p, tool, cls) => {
    const start = tool === 'fsp' ? 0 : x
    if (tool !== 'fsp') x += p.v
    return `<details class="part" id="disk-${p.id}">
      <summary><span class="pt-name"><b>${esc(p.name)}</b><span class="sub">${esc(p.what)}</span></span>
        <span class="pt-track" aria-hidden="true"><i class="${cls}" style="margin-left:${Wp(start)};width:${Wp(p.v)}"></i></span>
        <span class="pt-v">${gib(p.v)}</span><span class="pt-s${tool === 'fsp' ? ' none' : ''}">${tool === 'fsp' ? '–' : pct(p.v / ACCIO_ALL)}</span><span class="pt-s">${p.source ? pct(p.v / SRC.bytes) : '–'}</span></summary>
      <div class="tw"><table><thead><tr><th>Archive</th><th>Table</th><th class="r">On disk</th><th class="r">Of this part</th></tr></thead><tbody>${tables(p)}</tbody></table></div></details>`
  }
  return `<div class="part-list">
    <div class="part-head" aria-hidden="true"><span>Part</span><span>Place in the index, 0 to ${DOMAIN / GiB} GiB</span><span>On disk</span><span>Of accio’s index</span><span>Of the source</span></div>
    ${row(SAME, 'accio', 't-accio')}${MORE.map(p => row(p, 'accio', 't-more')).join('')}
    <div class="part-sum"><span><b>accio, the whole index</b></span><span></span><span class="pt-v">${gib(ACCIO_ALL)}</span><span class="pt-s none">100%</span><span class="pt-s">–</span></div>
    ${row(FSPP, 'fsp', 't-fsp')}
  </div>`
}

// --- speed: one lane per tool per kind, log scale, medians labeled
// The speed of one form of accio against FSP, kind by kind: the queries both answered, medians and p90.
const speedOf = tool => kinds.map(k => {
  const v = grades.filter(g => g.kind === k && answered(tl(g, tool)) && answered(tl(g, 'fsp')))
  const a = v.map(g => tl(g, tool).ms)
  const f = v.map(g => tl(g, 'fsp').ms)
  return {k, n: v.length, v, accio: {p50: median(a), p90: quantile(a, 0.9)}, fsp: {p50: median(f), p90: quantile(f, 0.9)}}
})
const FORM = {accio: 'accio CLI', 'accio-serve': 'accio serve'}
function strip(tool = 'accio') {
  const speed = speedOf(tool)
  const W = 820, left = 92, right = 20, laneH = 26, gap = 22, top = 26
  const lo = 1, hi = 10000
  const x = v => left + ((Math.log10(Math.min(Math.max(v, lo), hi)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * (W - left - right)
  const H = top + speed.length * (2 * laneH + gap) + 4
  const out = []
  for (const d of [1, 10, 100, 1000, 10000]) {
    out.push(`<line x1="${x(d)}" x2="${x(d)}" y1="${top - 8}" y2="${H - 6}" class="grid"/><text x="${x(d)}" y="12" class="tick" text-anchor="middle">${fms(d)}</text>`)
  }
  speed.forEach((s, i) => {
    const gy = top + i * (2 * laneH + gap)
    out.push(`<text x="0" y="${gy + laneH + 5}" class="kind">${KIND[s.k]}</text>`)
    for (const [j, t] of ['accio', 'fsp'].entries()) {
      const y = gy + j * laneH + laneH / 2
      out.push(`<line x1="${left}" x2="${W - right}" y1="${y}" y2="${y}" class="lane-rule"/>`)
      const src = t === 'accio' ? tool : 'fsp'
      const key = `${tool}-${s.k}-${t}`
      DATA.lanes[key] = s.v.map(g => [Math.round(x(tl(g, src).ms) * 10) / 10, g.qid, fms(tl(g, src).ms)])
      out.push(`<g class="lane-dots" data-lane="${key}" data-y="${y}" data-t="${t}" data-name="${esc(t === 'accio' ? FORM[tool] : 'FSP')}"></g>`)
      const m = s[t].p50
      out.push(`<line x1="${x(m)}" x2="${x(m)}" y1="${y - 10}" y2="${y + 10}" class="med"/><text x="${x(m) + 6}" y="${y - 6}" class="medv">${fms(m)}</text>`)
    }
    out.push(`<text x="${left - 10}" y="${gy + laneH / 2 + 4}" class="lane" text-anchor="end">${tool === 'accio' ? 'accio' : 'serve'}</text><text x="${left - 10}" y="${gy + laneH * 1.5 + 4}" class="lane" text-anchor="end">FSP</text>`)
  })
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${esc(`Time of every query by kind, ${FORM[tool]} and FSP, log scale`)}">${out.join('')}</svg>`
}
const speedTable = (tool = 'accio', speed = speedOf(tool)) => `<table><thead><tr><th>Kind</th><th class="r">Queries</th><th class="r">${FORM[tool]} p50</th><th class="r">${FORM[tool]} p90</th><th class="r">FSP p50</th><th class="r">FSP p90</th></tr></thead><tbody>${speed.map(s => `<tr><th scope="row">${KIND[s.k]}</th><td class="r">${s.n}</td><td class="r">${fms(s.accio.p50)}</td><td class="r">${fms(s.accio.p90)}</td><td class="r">${fms(s.fsp.p50)}</td><td class="r">${fms(s.fsp.p90)}</td></tr>`).join('')}</tbody></table>`

// --- which queries each tool answered in full: one cell per query
function cellState(g, t) {
  const x = tl(g, t)
  if (!x) return 'none'
  if (x.outcome === 'unsupported' || x.outcome === 'error') return 'fail'
  const r = x.grade?.recall
  if (r == null) return 'empty'
  return r >= 0.999 ? 'full' : r > 0 ? 'part' : 'zero'
}
function cells() {
  const size = 12, gapPx = 2, perRow = 40
  const rows = []
  for (const k of kinds) {
    const v = grades.filter(g => g.kind === k).sort((a, b) => a.qid.localeCompare(b.qid))
    for (const t of ['accio', 'fsp']) {
      const W = perRow * (size + gapPx)
      const key = `${k}-${t}`
      DATA.cells[key] = v.map(g => {
        const st = cellState(g, t)
        const r = tl(g, t)?.grade?.recall
        return [st, g.qid, {full: 'every match', part: `recall ${pc(r)}`, zero: 'none of the matches', fail: `could not run: ${tl(g, t)?.error ?? ''}`, empty: 'nothing to find', none: 'not run'}[st]]
      })
      const parts = ''
      const counts = s => v.filter(g => cellState(g, t) === s).length
      const summary = [counts('part') + counts('zero') ? `${counts('part') + counts('zero')} incomplete` : null, counts('fail') ? `${counts('fail')} could not run` : null].filter(Boolean).join(', ') || 'all complete'
      rows.push(`<div class="cell-row"><span class="cr-label">${t === 'accio' ? `<b>${KIND[k]}</b>` : ''}</span><span class="cr-tool"><span class="key k-${t}"></span>${t === 'accio' ? 'accio' : 'FSP'}</span>
        <svg viewBox="0 0 ${W} ${size}" width="${W}" height="${size}" class="cells" data-cells="${key}" data-t="${t}" role="img" aria-label="${esc(`${KIND[k]}, ${t}: ${summary}`)}">${parts}</svg><span class="cr-sum">${summary}</span></div>`)
    }
  }
  return rows.join('')
}

// --- what agents ask, on the Summary: the blocks of the disk chart over all calls, grouped by who can answer
function reachBlocks() {
  const both = new Set(['text', 'symbol', 'regex', 'file', 'semantic'])
  const name = {text: 'Text', symbol: 'Symbol', regex: 'Regex', file: 'File name', semantic: 'Semantic', references: 'References', implementations: 'Implementations', trace: 'Call paths', tests: 'Tests', context: 'Change context', impact: 'Impact'}
  const order = ['text', 'symbol', 'regex', 'file', 'semantic', 'references', 'implementations', 'trace', 'tests', 'context', 'impact']
  // A kind under 1% of the calls joins one block of its group, so no block is narrower than its gap.
  const all = order.map(k => cov.rows.find(r => r.kind === k)).filter(Boolean)
  const fold = (rs, kind, label) => {
    const small = rs.filter(r => r.calls < 0.01 * cov.total)
    const big = rs.filter(r => r.calls >= 0.01 * cov.total)
    if (small.length) {
      name[kind] = small.length === 1 ? name[small[0].kind] : `${label}: ${small.map(r => name[r.kind].toLowerCase()).join(', ')}`
      big.push({kind, calls: small.reduce((a, r) => a + r.calls, 0)})
    }
    return big
  }
  const rows = [...fold(all.filter(r => both.has(r.kind)), 'both-rest', 'Other'), ...fold(all.filter(r => !both.has(r.kind)), 'only-rest', 'Other')]
  const isBoth = r => both.has(r.kind) || r.kind === 'both-rest'
  const share = r => (100 * r.calls) / cov.total
  const seg = r => {
    const v = share(r)
    const cls = isBoth(r) ? 's-both' : 's-accio'
    const label = `${name[r.kind].replace(/:.*/, '')} ${Math.round(v)}%`
    const tip = `${name[r.kind]}: ${num(r.calls)} calls, ${v.toFixed(1)}% · ${isBoth(r) ? (r.kind === 'semantic' && fspDense === false ? 'FSP: BM25 only, no model' : 'both tools have a request') : 'only accio has a request'}`
    return `<span class="s ${cls} hit" tabindex="0" style="width:${v.toFixed(3)}%" data-tip="${esc(tip)}">${label.length * 7 + 14 <= (v / 100) * 336 ? `<span>${esc(label)}</span>` : label.length * 7 + 14 <= (v / 100) * 800 ? `<span class="wide-only">${esc(label)}</span>` : ''}</span>`
  }
  const bothShare = (100 * (cov.total - noRequest)) / cov.total
  return `<div class="reach" role="img" aria-label="${esc(`${num(cov.total)} agent calls by kind; ${pct(noRequest / cov.total)} have no FSP request`)}">
    <div class="d-brk"><span class="brk" style="left:0;width:calc(${bothShare.toFixed(3)}% - 2px)"><em>Both tools have a request · ${Math.round(bothShare)}%</em></span><span class="brk" style="left:${bothShare.toFixed(3)}%;width:${(100 - bothShare).toFixed(3)}%"><em class="end">Only accio · ${pct(noRequest / cov.total)}</em></span></div>
    <div class="d-bar">${rows.map(seg).join('')}</div></div>`
}

// --- what agents ask: one bar over all calls, grouped by who can answer
function reach() {
  const order = ['text', 'symbol', 'regex', 'file', 'semantic', 'references', 'implementations', 'trace', 'tests', 'context', 'impact']
  const name = {text: 'Text', symbol: 'Symbol', regex: 'Regex', file: 'File name', semantic: 'Semantic', references: 'References', implementations: 'Implementations', trace: 'Call paths', tests: 'Tests', context: 'Change context', impact: 'Impact'}
  const both = new Set(['text', 'symbol', 'regex', 'file', 'semantic'])
  const rows = order.map(k => cov.rows.find(r => r.kind === k)).filter(Boolean)
  const W = 820, H = 34, HB = 62
  let x0 = 0
  const segs = rows.map(r => {
    const w = (r.calls / cov.total) * W
    const cls = both.has(r.kind) ? 'seg-both' : 'seg-accio'
    const share = r.calls / cov.total
    // A label only where it fits: about 7 px a character at 12 px, 8 px of padding on each side.
    const full = `${name[r.kind]} ${pc(share)}`
    const label = w >= full.length * 7 + 16 ? full : w >= pc(share).length * 7 + 14 ? pc(share) : ''
    const labelSvg = label ? `<text x="${x0 + 8}" y="${H / 2 + 4}" class="seg-t ${cls}-t">${esc(label)}</text>` : ''
    const tip = `${name[r.kind]}: ${num(r.calls)} calls, ${(100 * share).toFixed(1)}% · ${both.has(r.kind) ? (r.kind === 'semantic' ? 'FSP: BM25 only, no model in the release' : 'both tools have a request') : 'only accio has a request'}`
    const s = `<g class="hit" tabindex="0" data-tip="${esc(tip)}"><rect x="${x0.toFixed(1)}" y="0" width="${Math.max(0.5, w - 2).toFixed(1)}" height="${H}" rx="4" class="${cls}"/>${labelSvg}</g>`
    x0 += w
    return s
  }).join('')
  const table = `<table><thead><tr><th>What the agent asked</th><th class="r">Calls</th><th class="r">Share</th><th>FSP request</th></tr></thead><tbody>${rows.map(r => `<tr><th scope="row">${esc(name[r.kind])}</th><td class="r">${num(r.calls)}</td><td class="r">${(100 * r.calls / cov.total).toFixed(1)}%</td><td>${both.has(r.kind) ? (r.kind === 'semantic' ? 'semanticSearch, BM25 only' : {text: 'textSearch', regex: 'textSearch', file: 'fileSearch', symbol: 'symbolSearch'}[r.kind]) : 'none'}</td></tr>`).join('')}</tbody></table>`
  // Brackets under the bar name the two groups, so a part too narrow for its label still reads.
  const bothCalls = rows.filter(r => both.has(r.kind)).reduce((a, r) => a + r.calls, 0)
  const bw = (bothCalls / cov.total) * W
  const bracket = (xa, xb, text) => `<path d="M${xa + 1} ${H + 6}v6h${xb - xa - 4}v-6" class="brk"/><text x="${xa + 1}" y="${H + 26}" class="brk-t">${esc(text)}</text>`
  const brackets = bracket(0, bw, `Both tools have a request · ${pc(bothCalls / cov.total)}`) + bracket(bw, W, '').replace('<text', '<text text-anchor="end"').replace(/x="([\d.]+)" y="(\d+)" class="brk-t"><\/text>/, `x="${W}" y="$2" class="brk-t">Only accio · ${pc(noRequest / cov.total)}</text>`)
  return {svg: `<svg viewBox="0 0 ${W} ${HB}" class="chart seg" role="img" aria-label="${esc(`${num(cov.total)} agent calls by kind; ${pc(noRequest / cov.total)} have no FSP request`)}">${segs}${brackets}</svg>`, table}
}

// --- declarations outside code: a mark per tool, then the lines a text search leaves to read
function declMatrix() {
  const KINDN = {'registry key': 'Registry key', 'extension point': 'Extension point', action: 'Action', 'Starlark function': 'Starlark function', 'Bazel target': 'Bazel target'}
  const mark = (x, t) => {
    const st = x.top1 ? 'first' : x.found ? 'found' : 'miss'
    const label = {first: 'first result', found: 'found, not first', miss: 'not found'}[st]
    return `<span class="mk mk-${st} mk-${t}" tabindex="0" data-tip="${esc(`${t === 'accio' ? 'accio symbol' : 'FSP symbolSearch'}: ${label}, ${fms(x.ms)}`)}"></span><span class="mk-l">${label}</span>`
  }
  const maxLines = Math.max(...structure.map(p => p.fspText.matches))
  const lw = v => Math.max(3, (Math.log10(v + 1) / Math.log10(maxLines + 1)) * 160)
  let last = null
  const rows = structure.map(p => {
    const head = p.kind !== last ? `<tr class="grp"><th colspan="4" scope="colgroup">${esc(KINDN[p.kind])}</th></tr>` : ''
    last = p.kind
    return `${head}<tr><th scope="row"><code>${esc(p.name)}</code>${p.origin === 'agent session' ? '<span class="sub">asked by an agent</span>' : ''}</th>
      <td>${mark(p.accio, 'accio')}</td><td>${mark(p.fspSymbol, 'fsp')}</td>
      <td><span class="lines" tabindex="0" data-tip="${esc(`FSP textSearch: ${num(p.fspText.matches)} lines in ${num(p.fspText.files)} files, ${fms(p.fspText.ms)}; the declaration is line ${p.fspText.rank ?? '–'}`)}"><span class="lbar" style="width:${lw(p.fspText.matches).toFixed(0)}px"></span>${num(p.fspText.matches)} lines</span></td></tr>`
  }).join('')
  return `<div class="tw"><table class="decl"><thead><tr><th>Name</th><th><span class="key k-accio"></span>accio symbol</th><th><span class="key k-fsp"></span>FSP symbolSearch</th><th>FSP text search: lines to read</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

// --- changes on disk: the time from the write to the first correct answer, per tool and probe
const TOOLN = {fsp: 'FSP', 'fsp-mark': 'FSP, request with highWaterMark', accio: 'accio CLI', 'accio-serve': 'accio serve', 'accio-serve-changed': 'accio serve, told what changed'}
const SCEN = {edit: 'A function added to a file', add: 'A new file', delete: 'A file deleted'}
const toolKey = t => (t.startsWith('fsp') ? 'fsp' : 'accio')
function freshSection() {
  if (!fresh) return ''
  const files = fresh.runs.filter(r => r.scenario !== 'move')
  const kindsOf = [...new Set(files.flatMap(r => r.probes.map(p => p.kind)))]
  const all = files.flatMap(r => r.probes.map(p => p.correctAtMs)).filter(x => x != null)
  const hi = Math.max(1000, ...all)
  const w = v => Math.max(3, (Math.log10(v + 1) / Math.log10(hi + 1)) * 120)
  const cell = p => {
    if (p.correctAtMs == null) return `<td><span class="stale" tabindex="0" data-tip="${esc(`still wrong after ${fms(fresh.waitMs)}, ${p.attempts} requests`)}">stale</span></td>`
    const tip = `${fms(p.correctAtMs)} from the write to the right answer; ${p.first.ok ? 'the first answer was right' : `the first answer was wrong, right after ${p.attempts} requests`}${p.labels?.length ? `; ${p.labels.join(', ')}` : ''}`
    return `<td><span class="lines" tabindex="0" data-tip="${esc(tip)}"><span class="lbar t-${p.tool}" style="width:${w(p.correctAtMs).toFixed(0)}px"></span>${fms(p.correctAtMs)}${p.first.ok ? '' : ' <span class="sub-i">first wrong</span>'}</span></td>`
  }
  let last = null
  const rows = files.map(r => {
    const head = r.scenario !== last ? `<tr class="grp"><th colspan="${kindsOf.length + 1}" scope="colgroup">${esc(SCEN[r.scenario] ?? r.scenario)}</th></tr>` : ''
    last = r.scenario
    return `${head}<tr><th scope="row"><span class="key k-${toolKey(r.tool)}"></span>${esc(TOOLN[r.tool] ?? r.tool)}</th>${kindsOf.map(k => {
      const p = r.probes.find(x => x.kind === k)
      return p ? cell({...p, tool: toolKey(r.tool)}) : '<td>–</td>'
    }).join('')}</tr>`
  }).join('')
  const moves = fresh.runs.filter(r => r.scenario === 'move')
  const moveRows = moves.flatMap(r => r.legs.map((l, i) => {
    const t = p => (p.correctAtMs == null ? 'stale' : fsec(p.correctAtMs / 1000))
    const [appear, gone] = l.probes
    return `<tr><th scope="row"><span class="key k-${toolKey(r.tool)}"></span>${esc(TOOLN[r.tool] ?? r.tool)}<span class="sub">${i === 0 ? `to ${esc(fresh.move.spec)}` : 'back to HEAD'}</span></th>
      <td class="r">${fsec(l.checkoutMs / 1000)}</td><td class="r">${t(appear)}</td><td class="r">${t(gone)}</td><td class="r">${l.readyMs == null ? '–' : fsec(l.readyMs / 1000)}</td>
      <td class="r">${l.peakRssKb ? fbytes(l.peakRssKb * 1024) : '–'}</td><td class="r">${l.diskBytes?.[0] != null && l.diskBytes?.[1] != null ? fbytes(Math.abs(l.diskBytes[1] - l.diskBytes[0])) : '–'}</td></tr>`
  })).join('')
  return `<section>
  <h2>When files change</h2>
  <p class="note">The time from a write on the disk to the first right answer, each tool with a change of its own. accio answers from the disk at the time of the query; FSP keeps its index current with a file watcher, and a request may carry a high water mark to wait for every earlier change. A bar is on a log scale; <b>stale</b> is still wrong after ${fms(fresh.waitMs)}.</p>
  <div class="tw"><table class="decl"><thead><tr><th>Tool</th>${kindsOf.map(k => `<th>${esc({text: 'Text', file: 'File name', symbol: 'Declaration'}[k] ?? k)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>
  ${moves.length ? `<h3>Moving the checkout ${esc(fresh.move.spec)}: ${num(fresh.move.changedFiles)} files change</h3>
  <p class="note"><code>${esc(fresh.move.onlyRev)}</code> exists only in the older tree, <code>${esc(fresh.move.onlyHead)}</code> only at HEAD. One tool ran at a time. The times are from the end of <code>git checkout</code>, when an agent would ask next. The checkout’s own time is in its column as measured, one run per leg in the order FSP, accio CLI, accio serve: it is no comparison of the tools, since the time of <code>git checkout</code> alone varies with the load and the file cache. <b>stale</b> is still wrong after ${fms(fresh.moveWaitMs ?? fresh.waitMs)}.</p>
  <div class="tw"><table><thead><tr><th>Tool</th><th class="r">git checkout</th><th class="r">Old file appears</th><th class="r">New file gone</th><th class="r">Index ready</th><th class="r">Peak memory</th><th class="r">Disk change</th></tr></thead><tbody>${moveRows}</tbody></table></div>` : ''}
</section>`
}

// --- library declarations: accio indexes the libraries of the build, FSP the checkout
function libsSection() {
  if (!libProbes) return ''
  const rows = libProbes.probes.map(p => `<tr><th scope="row"><code>${esc(p.name)}</code><span class="sub">${p.source === 'agent session' ? `asked by agents ${p.calls}×` : 'sample'}</span></th>
    <td>${p.accio.first ? `<span class="mk mk-first mk-accio"></span><code class="path">${esc(p.accio.first.file)}:${p.accio.first.line}</code><span class="sub">${fms(p.accio.ms)}</span>` : `<span class="mk mk-miss"></span>${p.accio.libHitsOther ? `${p.accio.libHitsOther} library hits, none of this name` : 'no library hit'}`}</td>
    <td><span class="mk mk-miss"></span>${p.fsp.symbolHits ? `${p.fsp.symbolHits} declarations of the simple name in the checkout` : 'nothing'}<span class="sub">text search: ${num(p.fsp.textFiles)}${p.fsp.textCut ? '+' : ''} files mention it</span></td></tr>`).join('')
  const L = cov.library
  return `<section>
  <h2>Declarations in libraries</h2>
  <p class="note">accio also indexes the sources and class files of the ${accioLibs.toLocaleString('en-US')} libraries the build uses, so a question about a library type lands on its declaration. FSP indexes the search folders, so the agent gets the checkout’s uses at best.${L ? ` In the session files, ${num(L.anyTotal)} of ${num(cov.total)} accio calls had a library hit and ${num(L.firstTotal)} a library hit first${L.first?.symbol ? ` (${num(L.first.symbol)} of them <code>accio symbol</code>)` : ''}.` : ''}${libProbes?.probes?.length && libProbes.probes.every(p => p.source === 'sample') ? ` The probes come from <code>accio symbol</code> calls whose first hit is a library; these sessions have none (their library calls are text, regex and file searches scoped to <code>@lib/…</code>, which FSP cannot run either), so the table asks the sample names.` : ''}</p>
  <div class="tw"><table class="libs"><thead><tr><th>Name</th><th><span class="key k-accio"></span>accio symbol</th><th><span class="key k-fsp"></span>FSP</th></tr></thead><tbody>${rows}</tbody></table></div>
</section>`
}

// --- what else accio answers: each command FSP has no request for, on a real question of the agents
function capsSection() {
  if (!caps) return ''
  const callsOf = k => cov.rows.find(r => r.kind === k)?.calls
  const CMD = {references: 'accio references', implementations: 'accio implementations', trace: 'accio trace', impact: 'accio impact', tests: 'accio tests', context: 'accio context', unused: 'accio unused', modules: 'accio modules', diff: 'accio diff', ref: 'accio --ref REV …'}
  const rows = caps.rows.map(r => r.missing
    ? `<tr><th scope="row">${esc(r.asks)}</th><td><code>${esc(CMD[r.kind])}</code></td><td colspan="3" class="sub-i">${esc(r.missing)}</td><td>none</td></tr>`
    : `<tr><th scope="row">${esc(r.asks)}<span class="sub">${callsOf(r.kind) ? `${num(callsOf(r.kind))} agent calls` : 'no agent call in the period'}</span></th>
      <td><code>${esc(CMD[r.kind])}</code><details class="ex"><summary>${esc(String(r.q).slice(0, 48))}</summary><pre>${esc(r.head)}</pre></details></td>
      <td class="r">${fms(r.ms)}</td><td class="r">${r.hits ?? '–'}</td><td>${esc(r.quality ?? '–')}${r.complete === false ? ', partial' : ''}</td><td>none</td></tr>`).join('')
  return `<section>
  <h2>What else accio answers</h2>
  <p class="note">The questions FSP has no request for, each asked on this checkout with a recent question of the agents. The type and call graph of accio answer them as a lead with its quality: <code>structural</code> from recorded declarations and resolved calls, <code>heuristic</code> where names are guessed.</p>
  <div class="tw"><table class="caps"><thead><tr><th>The agent asks</th><th>accio</th><th class="r">Time</th><th class="r">Hits</th><th>Quality</th><th><span class="key k-fsp"></span>FSP</th></tr></thead><tbody>${rows}</tbody></table></div>
  <p class="note">FSP has what accio has not: the declaration around a text match (<code>enclosing</code>), an explanation of an empty answer, unsaved editor buffers (<code>didOpen</code>), a high water mark, streamed results and cancellation of a running search.</p>
</section>`
}

// --- what the agent does with FSP instead (step 14, `substitutes`): the share of calls with no FSP request counts accio's
// vocabulary, not the work an agent cannot do with FSP. For `references` and `implementations` the agent searches the
// name as a word and reads the lines: the lines to read against accio's uses, and the files of accio's answer the text
// does not hold.
const SUBS = caps?.substitutes?.length ? caps.substitutes : null
const subsOf = kind => (SUBS ?? []).filter(r => r.kind === kind)
function subsAgg(kind) {
  const v = subsOf(kind)
  if (!v.length) return null
  const ratios = v.filter(r => r.accioUses > 0).map(r => r.textLines / r.accioUses)
  // A search stopped at the cap holds the files of its first lines only: its misses are the cap's, not the method's.
  // Such a question counts in the lines (as a floor), not in the files the text holds.
  const done = v.filter(r => !r.text.cut)
  return {
    n: v.length, textLines: median(v.map(r => r.textLines)), textFiles: median(v.map(r => r.textFiles)),
    accioUses: median(v.map(r => r.accioUses)), accioFiles: median(v.map(r => r.accioFiles)), ratio: median(ratios),
    recall: median(done.filter(r => r.fileRecall != null).map(r => r.fileRecall)), missedIn: done.filter(r => r.missedCount > 0).length, done: done.length,
    // The questions where the text buries the answer: ten lines or more to read per use accio names, or a stopped search.
    tenfold: v.filter(r => r.text.cut || (r.accioUses > 0 && r.textLines >= 10 * r.accioUses)).length,
    cut: v.filter(r => r.text.cut).length, textMs: median(v.map(r => r.text.ms)), accioMs: median(v.map(r => r.accio.ms)),
  }
}
const KINDQ = {references: 'Who uses this name?', implementations: 'Who implements or extends this type?'}
// One sentence for the Summary: what a missing request costs the agent.
function subsLead() {
  const a = subsAgg('references')
  if (!a) return ''
  const textMax = caps.substituteMeta?.textMax
  return `<p class="note"><b>A missing request costs little for a rare name and a lot for a common one.</b> The share above counts what FSP has no request for, not what an agent cannot do with FSP: to find the uses of a name it searches the name as text and reads the lines. On ${a.n} sampled <code>references</code> questions of the agents, FSP’s text search returned a median of ${num(a.textLines)} lines in ${num(a.textFiles)} files where accio named ${num(a.accioUses)} uses in ${num(a.accioFiles)} files, ${a.ratio == null ? '' : `${a.ratio >= 10 ? Math.round(a.ratio) : a.ratio.toFixed(1)}× the lines to read. A common name buries the answer: in ${a.tenfold} of ${a.n} questions the text gave ten lines or more per use, `}${a.cut ? `${a.cut} of the searches stopped at ${num(textMax)} lines, and ` : ''}in ${a.missedIn} of the ${a.done} searches that finished the text left out files of accio’s answer.</p>`
}
function subsSection() {
  if (!SUBS) return ''
  const m = caps.substituteMeta
  const aggRows = ['references', 'implementations'].map(k => [k, subsAgg(k)]).filter(([, a]) => a).map(([k, a]) => `<tr><th scope="row">${esc(KINDQ[k])}<span class="sub">${a.n} sampled of ${num(m.kinds[k].distinct)} distinct questions</span></th>
    <td class="r">${num(a.accioUses)} in ${num(a.accioFiles)}</td><td class="r">${fms(a.accioMs)}</td><td class="r">${num(a.textLines)} in ${num(a.textFiles)}</td><td class="r">${fms(a.textMs)}</td><td class="r">${a.tenfold} of ${a.n}</td><td class="r">${pc(a.recall)}</td><td class="r">${a.missedIn} of ${a.done}${a.cut ? `<span class="sub">${a.cut} stopped at ${num(m.textMax)} lines</span>` : ''}</td></tr>`).join('')
  const rows = SUBS.map(r => `<tr><th scope="row"><code>${esc(String(r.q).slice(0, 60))}</code>${r.scopes.length ? `<span class="sub">in ${esc(r.scopes.join(' ').slice(0, 60))}</span>` : ''}<span class="sub">${esc(r.kind)}</span></th>
    <td class="r">${num(r.accioUses)} in ${num(r.accioFiles)}${r.libHits ? `<span class="sub">+${num(r.libHits)} in libraries</span>` : ''}</td><td class="r">${num(r.textLines)}${r.text.cut ? '+' : ''} in ${num(r.textFiles)}</td>
    <td class="r">${r.text.cut ? `<span class="sub-i">stopped at ${num(m.textMax)}</span>` : pc(r.fileRecall)}</td><td>${r.text.cut ? '–' : r.missedCount ? `<code class="path">${esc(r.missedFiles[0])}</code>${r.missedCount > 1 ? `<span class="sub">and ${r.missedCount - 1} more</span>` : ''}` : '–'}</td></tr>`).join('')
  return `<section>
  <h2>What the agent does with FSP instead</h2>
  <p class="note">FSP has no request for the uses or the subtypes of a name, so an agent with FSP searches the name as a word (<code>textSearch</code>, a case-sensitive <code>\\bname\\b</code> in the scopes of the question) and reads through the lines. The questions are a seeded sample of the agents’ <code>references</code> and <code>implementations</code> calls in the session files, without flags that change what accio answers (${num(Object.values(m.kinds).reduce((n, k) => n + k.withOtherFlags, 0))} calls left out), among those accio still answers on this checkout. accio’s answer is the reference only for which files hold its uses: a line the text finds and accio does not is not counted as wrong, it is a line to read.</p>
  <div class="tw"><table><thead><tr><th>The agent asks</th><th class="r">accio: uses in files</th><th class="r">accio time</th><th class="r">FSP text: lines in files</th><th class="r">FSP time</th><th class="r">10× the lines or more</th><th class="r">Files of accio’s answer the text holds</th><th class="r">Finished searches that miss some</th></tr></thead><tbody>${aggRows}</tbody></table></div>
  <p class="note">Medians over the sample; the lines of a search that stopped at ${num(m.textMax)} count as ${num(m.textMax)}, so a median with such searches is a floor. The files held are counted over the searches that finished. The text misses a use written another way: a Kotlin property (<code>virtualFile</code> for <code>getVirtualFile</code>), an alias, an override reached through a supertype. accio’s uses in libraries are left out: FSP indexes the checkout only.</p>
  <details><summary>Every question</summary><div class="tw"><table><thead><tr><th>Question</th><th class="r">accio: uses in files</th><th class="r">FSP text: lines in files</th><th class="r">Files held</th><th>A file the text misses</th></tr></thead><tbody>${rows}</tbody></table></div></details>
</section>`
}

// --- the gaps, as short lists
const gapList = (list, t) => list.map(g => {
  const x = tl(g, t)
  const why = x.outcome === 'unsupported' || x.outcome === 'error' ? esc(x.error) : `found ${x.grade?.hits ?? 0} of ${g.truth}; missed ${esc((x.missed ?? []).slice(0, 1).join(''))}${x.missedCount > 1 ? ` and ${x.missedCount - 1} more` : ''}`
  return `<li><span class="kchip">${esc(g.kind)}</span><code>${esc(String(g.q).replace(/\n/g, '⏎').slice(0, 70))}</code>${g.scopes?.length ? ` <span class="scope">in ${esc(g.scopes.join(' ').slice(0, 70))}</span>` : ''}<div class="why">${why}</div></li>`
}).join('')
const fspPartial = grades.filter(g => tl(g, 'fsp')?.outcome === 'partial')

const R = reach()
const TOC = [['summary', 'Summary'], ['disk', 'Index on disk'], ['build', 'Build and update'], ['speed', 'Speed'], ['answers', 'Answers'], ['beyond', 'Beyond FSP'], ['details', 'Details']]
// Tabs inside a section, for what is deep or would mix two things on one chart: links to #<id>-<panel>; without the
// script every panel shows. A hash that names a panel, or anything inside one, selects it.
function tabset(id, panels, ids = panels.map((_, i) => String(i + 1))) {
  return `<div class="tabset" data-tabset="${id}"><div class="tabs" role="tablist">${panels.map(([name], i) => `<a role="tab" href="#${id}-${ids[i]}" aria-controls="${id}-${ids[i]}" aria-selected="${i === 0}" tabindex="${i ? -1 : 0}">${esc(name)}</a>`).join('')}</div>
    ${panels.map(([, body], i) => `<div class="tp" role="tabpanel" id="${id}-${ids[i]}"${i ? ' hidden' : ''}>${body}</div>`).join('')}</div>`
}
// What else accio answers, for the Summary: the question, the command, its time on this checkout.
function capsBrief() {
  const CMD = {references: 'references', implementations: 'implementations', trace: 'trace', impact: 'impact', tests: 'tests', context: 'context', unused: 'unused', modules: 'modules', diff: 'diff', ref: '--ref REV'}
  return `<ul class="brief">${caps.rows.filter(r => !r.missing).map(r => `<li><span>${esc(r.asks)}</span><code>accio ${esc(CMD[r.kind])}</code><span class="r">${fms(r.ms)}</span></li>`).join('')}</ul>`
}
// The load average of the builds, start and end of each phase, from the build records (the tools' own work included:
// a build takes every core and the 1-minute load average decays over minutes into the next phase).
const buildLoads = Object.values(B ?? {}).flatMap(r => Array.isArray(r?.load) ? r.load : []).filter(Number.isFinite)
const buildLoadRange = buildLoads.length ? `${Math.min(...buildLoads).toFixed(0)}–${Math.max(...buildLoads).toFixed(0)}` : null
const loadNote = loadP50 > 8 ? `<p class="warn"><b>Measured under load.</b> The load average was near ${loadP50.toFixed(0)} while the queries ran${buildLoadRange ? ` and ${buildLoadRange} during the builds` : ''}, the tools' own work included: a build takes every core, and the load average decays over minutes into the next phase. Both tools ran under the same conditions and in alternating order, so the comparison holds; absolute times on an idle machine are lower.</p>` : ''

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="claude:viewport-fit-sides" content="cover">
<title>FSP × accio on Ultimate</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap">
<script>document.documentElement.classList.add('js')</script>
<style>
/* Layout: one reading column; a scorecard answers the question, each section below shows one chart and its numbers. */
:root {
  --bg: #f6f7f9; --panel: #ffffff; --fg: #15171a; --fg2: #555c66; --muted: #7a818c; --line: #e4e7eb; --soft: #eef0f3;
  --accio: #257de0; --accio-wash: rgba(37,125,224,.22); --fsp: #f47230; --fsp-wash: rgba(244,114,48,.24);
  --both: #aeb5bf; --crit: #dc3c3d; --on-fill: #ffffff; --on-light: #15171a;
  /* what only accio keeps: a lighter step of accio's own hue, so it reads as accio's and recedes */
  --accio-more: #84b9f3; --on-more: #0b0b0b; --grid: #e7e9ec;
  --sans: Inter, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg: #111316; --panel: #191b1f; --fg: #eceef1; --fg2: #b3b9c2; --muted: #8b929c; --line: #2c3036; --soft: #23262b;
  --accio: #338ced; --accio-wash: rgba(51,140,237,.28); --fsp: #e76624; --fsp-wash: rgba(231,102,36,.3);
  --both: #59606a; --crit: #ff6b6b; --on-fill: #ffffff; --on-light: #ffffff; --accio-more: #1757ac; --on-more: #ffffff; --grid: #2a2d33; color-scheme: dark } }
:root[data-theme="dark"] {
  --bg: #111316; --panel: #191b1f; --fg: #eceef1; --fg2: #b3b9c2; --muted: #8b929c; --line: #2c3036; --soft: #23262b;
  --accio: #338ced; --accio-wash: rgba(51,140,237,.28); --fsp: #e76624; --fsp-wash: rgba(231,102,36,.3);
  --both: #59606a; --crit: #ff6b6b; --on-fill: #ffffff; --on-light: #ffffff; --accio-more: #1757ac; --on-more: #ffffff; --grid: #2a2d33; color-scheme: dark }
* { box-sizing: border-box }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 var(--sans); -webkit-font-smoothing: antialiased;
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); padding-block: 40px 64px }
main { max-width: 960px; margin: 0 auto; display: grid; gap: 24px }
h1, h2, h3 { text-wrap: balance; margin: 0; line-height: 1.2; letter-spacing: -.01em }
h1 { font-size: clamp(30px, 5vw, 44px); font-weight: 700; letter-spacing: -.02em }
h2 { font-size: 22px; font-weight: 650 }
h3 { font-size: 15px; font-weight: 600 }
p { margin: 0; max-width: 70ch }
/* Links and focus wear the text ink: the two tool colours mean a tool and nothing else. */
a { color: inherit; text-decoration-color: var(--muted); text-underline-offset: 3px }
a:hover { text-decoration-color: currentColor }
:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; border-radius: 3px }
section { display: grid; gap: 16px; min-width: 0 }
.lede { font-size: 17px; color: var(--fg2); max-width: 66ch }
.facts { display: flex; flex-wrap: wrap; gap: 6px 20px; color: var(--muted); font-size: 13px }
.facts b { color: var(--fg2); font-weight: 500 }
.warn { font-size: 13.5px; color: var(--fg2); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; max-width: none }
.head { display: grid; gap: 16px }
.key { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px }
.k-accio { background: var(--accio) } .k-fsp { background: var(--fsp) } .k-more { background: var(--accio-more) } .k-both { background: var(--both) }
.lg { white-space: nowrap; margin-right: 12px; font-weight: 500; color: var(--fg2) }
.tw { overflow-x: auto; background: var(--panel); border: 1px solid var(--line); border-radius: 10px }
table { border-collapse: collapse; width: 100%; font-size: 14px }
th, td { padding: 8px 14px; text-align: left; vertical-align: middle }
thead th { font-size: 12px; color: var(--muted); font-weight: 600; white-space: nowrap; border-bottom: 1px solid var(--line); padding-block: 10px }
tbody th { font-weight: 500 }
tbody tr + tr > * { border-top: 1px solid var(--soft) }
tr.grp th { font-size: 11.5px; text-transform: uppercase; letter-spacing: .07em; color: var(--muted); font-weight: 600; padding-top: 18px; border-top: 1px solid var(--line) !important }
tbody tr.grp:first-child th { border-top: 0 !important; padding-top: 12px }
td.r, th.r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap }
.sub { display: block; color: var(--muted); font-size: 12px; font-weight: 400; margin-top: 1px }
.score th[scope="row"] { width: 34%; min-width: 190px }
.score td.bars { width: 52%; min-width: 300px; padding-block: 6px }
.score td.win { white-space: nowrap }
.pair-svg { width: 100%; max-width: 420px; height: 30px; display: block; overflow: visible }
.pair-svg .val { fill: var(--fg); font: 500 12px var(--sans); font-variant-numeric: tabular-nums }
.b-accio { fill: var(--accio) } .b-fsp { fill: var(--fsp) }
.chip { display: inline-flex; align-items: center; gap: 2px; font-size: 12.5px; color: var(--fg2); background: var(--soft); border-radius: 999px; padding: 2px 10px 2px 8px }
.chip b { font-weight: 650; color: var(--fg); margin-left: 3px; font-variant-numeric: tabular-nums }
.chip.even { padding-left: 10px; color: var(--muted) }
.chart { width: 100%; min-width: 620px; height: auto; display: block; padding: 12px 14px 8px }
.chart .grid { stroke: var(--line); stroke-width: 1 }
.chart .lane-rule { stroke: var(--soft); stroke-width: 1 }
.chart .tick { fill: var(--muted); font: 11px var(--mono) }
.chart .kind { fill: var(--fg); font: 600 13px var(--sans) }
.chart .lane { fill: var(--muted); font: 12px var(--sans) }
.chart .dot { stroke: var(--panel); stroke-width: 2; fill-opacity: .9 }
.chart .d-accio { fill: var(--accio) } .chart .d-fsp { fill: var(--fsp) }
.chart .med { stroke: var(--fg); stroke-width: 2; stroke-linecap: round }
.chart .medv { fill: var(--fg); font: 600 11.5px var(--sans); paint-order: stroke; stroke: var(--panel); stroke-width: 3px }
.hit { cursor: default; outline: none }
.hit:hover .dot, .hit:focus .dot { r: 6 }
.hit:hover path, .hit:focus path, .hit:hover rect[class], .hit:focus rect[class] { filter: brightness(1.12) }
.hit:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px }
.seg { min-width: 620px }
.seg-both { fill: var(--both) } .seg-accio { fill: var(--accio) }
.seg-t { font: 600 12px var(--sans) }
.brk { fill: none; stroke: var(--muted); stroke-width: 1 } .brk-t { fill: var(--fg2); font: 500 12.5px var(--sans) } .seg-both-t { fill: var(--on-light) } .seg-accio-t { fill: var(--on-fill) }
.legend { display: flex; flex-wrap: wrap; gap: 6px 20px; font-size: 13px; color: var(--fg2); align-items: center }
.legend .key.both { background: var(--both) }
.cells-wrap { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; overflow-x: auto; display: grid; gap: 6px }
.cell-row { display: grid; grid-template-columns: 82px 66px max-content 1fr; align-items: center; gap: 10px; font-size: 13px; min-width: 760px }
.cell-row:nth-child(2n+1):not(:first-child) { margin-top: 8px }
.cr-label b { font-weight: 600 } .cr-tool { color: var(--fg2) } .cr-sum { color: var(--muted); font-size: 12.5px }
.cells .c-full.c-accio { fill: var(--accio) } .cells .c-full.c-fsp { fill: var(--fsp) }
.cells .c-part.c-accio, .cells .c-zero.c-accio { fill: var(--accio-wash); stroke: var(--accio); stroke-width: 1.5 }
.cells .c-part.c-fsp, .cells .c-zero.c-fsp { fill: var(--fsp-wash); stroke: var(--fsp); stroke-width: 1.5 }
.cells .c-empty { fill: var(--soft) }
.cells .c-fail { fill: var(--panel); stroke: var(--crit); stroke-width: 1.5 }
.cells .x { stroke: var(--crit); stroke-width: 1.6; stroke-linecap: round }
.legend .cell { display: inline-block; width: 12px; height: 12px; border-radius: 2px; margin-right: 6px; vertical-align: -2px }
.cell.full { background: var(--fg2) } .cell.part { background: var(--soft); box-shadow: inset 0 0 0 1.5px var(--fg2) } .cell.empty { background: var(--soft) }
.cell.fail { background: var(--panel); box-shadow: inset 0 0 0 1.5px var(--crit) }
table.decl td { white-space: nowrap }
.mk { display: inline-block; width: 12px; height: 12px; border-radius: 50%; vertical-align: -2px; margin-right: 8px; outline: none }
.mk-first.mk-accio { background: var(--accio) } .mk-first.mk-fsp { background: var(--fsp) }
.mk-found.mk-accio { background: linear-gradient(90deg, var(--accio) 50%, var(--accio-wash) 50%); box-shadow: inset 0 0 0 1.5px var(--accio) }
.mk-found.mk-fsp { background: linear-gradient(90deg, var(--fsp) 50%, var(--fsp-wash) 50%); box-shadow: inset 0 0 0 1.5px var(--fsp) }
.mk-miss { background: transparent; box-shadow: inset 0 0 0 1.5px var(--muted) }
.mk-l { color: var(--fg2); font-size: 13px } .mk-miss + .mk-l { color: var(--muted) }
.lines { display: inline-flex; align-items: center; gap: 8px; color: var(--fg2); font-size: 13px; font-variant-numeric: tabular-nums; outline: none }
.lbar { display: inline-block; height: 8px; border-radius: 0 4px 4px 0; background: var(--both) }
.lbar.t-accio { background: var(--accio) } .lbar.t-fsp { background: var(--fsp) }
.stale { display: inline-block; font-size: 12px; font-weight: 600; color: var(--crit); border: 1px solid var(--crit); border-radius: 999px; padding: 0 8px; outline: none }
.sub-i { color: var(--muted); font-size: 12px }
code.path { font-size: 12px; word-break: break-all }
table.libs th[scope=row] { min-width: 200px; word-break: break-word } table.libs td { min-width: 180px }
table.caps td, table.caps th { vertical-align: top }
details.ex summary { font-size: 12px; color: var(--muted); cursor: pointer }
details.ex pre { font: 11.5px/1.45 var(--mono); max-width: min(520px, 70vw); overflow-x: auto; white-space: pre; background: var(--soft); border-radius: 6px; padding: 8px 10px; margin: 6px 0 0 }
.cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 24px }
.cols > div { min-width: 0; display: grid; gap: 10px; align-content: start }
ul.gaps { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px }
ul.gaps li { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 9px 12px; min-width: 0; overflow-wrap: anywhere; font-size: 13.5px }
.why, .scope { font-size: 12.5px; color: var(--muted) }
.kchip { font-size: 10.5px; text-transform: uppercase; letter-spacing: .06em; background: var(--soft); border-radius: 4px; padding: 1px 6px; margin-right: 8px; color: var(--fg2) }
code { font-family: var(--mono); font-size: 12.5px; overflow-wrap: anywhere }
td code, li code, p code { background: var(--soft); padding: 1px 5px; border-radius: 4px }
.note { font-size: 13.5px; color: var(--fg2); overflow-wrap: anywhere }
details { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 0 16px }
details > summary { cursor: pointer; padding: 12px 0; font-weight: 500; color: var(--fg2); font-size: 14px }
details[open] > summary { border-bottom: 1px solid var(--soft); margin-bottom: 8px }
tr.sum th, tr.sum td { font-weight: 600; border-top: 1px solid var(--line) }
details > .tw { border: 0; margin: 0 -16px 8px } details ul { margin: 4px 0 16px; padding-left: 20px; display: grid; gap: 8px; font-size: 14px; color: var(--fg2) }

/* One long page: a sticky row of section links (the current one marked as you scroll), each section in turn. */
.sec { display: grid; gap: 32px; min-width: 0; scroll-margin-top: 56px; padding-top: 24px }
.sec + .sec { border-top: 1px solid var(--line); padding-top: 40px }
.sec > h2 { font-size: 24px }
[id] { scroll-margin-top: 60px }
.toc, .tabs { display: flex; gap: 4px; overflow-x: auto; scrollbar-width: none; -webkit-overflow-scrolling: touch }
.toc::-webkit-scrollbar, .tabs::-webkit-scrollbar { display: none }
.toc { position: sticky; top: env(safe-area-inset-top, 0px); z-index: 10; background: var(--bg); margin-inline: -16px; padding-inline: 16px; border-bottom: 1px solid var(--line) }
.toc a, .tabs a { flex: none; padding: 12px 10px 10px; font-size: 14px; font-weight: 500; color: var(--fg2); text-decoration: none; white-space: nowrap; border-bottom: 2px solid transparent; outline-offset: -2px }
.toc a:hover, .tabs a:hover { color: var(--fg) }
.toc a[aria-current="true"], .tabs a[aria-selected="true"] { color: var(--fg); font-weight: 600; border-bottom-color: var(--fg) }
/* Tabs inside a section: a deep or a second view of the same data; without the script every panel shows. */
.tabset { display: grid; gap: 14px; min-width: 0 }
.tabset .tabs { border-bottom: 1px solid var(--line) }
.tabset .tabs a { padding: 8px 10px 7px; font-size: 13.5px }
.tp { display: grid; gap: 14px; min-width: 0 }
.js .tp[hidden] { display: none }
ul.brief { list-style: none; margin: 4px 0 0; padding: 12px 0 0; border-top: 1px solid var(--line); display: grid; gap: 6px; font-size: 13.5px }
ul.brief li { display: grid; grid-template-columns: minmax(0, 1fr) auto 70px; gap: 12px; align-items: baseline; color: var(--fg2) }
ul.brief code { background: none; padding: 0; color: var(--fg) }
ul.brief .r { text-align: right; font-variant-numeric: tabular-nums }
@media (max-width: 600px) { ul.brief li { grid-template-columns: minmax(0, 1fr) auto; } ul.brief li span:first-child { grid-column: 1 / -1 } }
tr.grp a { text-decoration: none } tr.grp a:hover { color: var(--fg) }
.lede b { color: var(--fg); font-weight: 600 }
.method ul { margin: 0; padding-left: 20px; display: grid; gap: 8px; font-size: 14px; color: var(--fg2) }
@media print { .js .tp[hidden] { display: grid } .toc, .tabs { display: none } }
/* A phone: the row's name and its chip share a line, the bars take the next one. */
@media (max-width: 600px) {
  .score { overflow-x: visible }
  .score thead { display: none }
  .score tr { display: grid; grid-template-columns: 1fr auto; align-items: start }
  .score tr.grp { display: block }
  .score tr > * { border-top: 0 !important }
  .score tr + tr { border-top: 1px solid var(--soft) }
  .score tr.grp { border-top: 1px solid var(--line) } .score tr.grp:first-child { border-top: 0 }
  .score tr.grp th { display: block; border-top: 0 !important }
  .score th[scope="row"] { grid-area: 1 / 1; width: auto; min-width: 0; padding-bottom: 0 }
  .score td.win { grid-area: 1 / 2; width: auto; padding-bottom: 0; padding-left: 0 }
  .score td.bars { grid-area: 2 / 1 / 3 / -1; width: auto; min-width: 0; padding-top: 6px; padding-bottom: 10px }
}
/* The index on disk: two bars on one scale. HTML, so that its text keeps its size at any width. */
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 18px 20px 16px; display: grid; gap: 14px; min-width: 0 }
.disk { display: grid; grid-template-columns: 104px minmax(0, 1fr); column-gap: 12px; position: relative; grid-template-areas: ". brk" "an abar" ". names" "fn fbar" ". axis" }
.d-grid { grid-column: 2; grid-row: 2 / 5; position: relative }
.d-grid i { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--grid) }
.d-brk { grid-area: brk; position: relative; height: 30px }
.disk .brk, .reach .brk { position: absolute; bottom: 4px; height: 6px; border: 1px solid var(--muted); border-bottom: 0; fill: none; stroke: none }
.brk em { position: absolute; left: -1px; bottom: 9px; font: 500 12.5px var(--sans); font-style: normal; color: var(--fg2); white-space: nowrap }
.brk em.end { left: auto; right: -1px }
.d-name { display: grid; align-content: center; font-size: 13px; line-height: 1.3 }
.d-name b { font-weight: 600 } .d-name span:last-child { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums }
.d-an { grid-area: an } .d-fn { grid-area: fn }
.d-bar { display: flex; height: 28px; position: relative; min-width: 0 }
.d-abar { grid-area: abar } .d-fbar { grid-area: fbar }
.s { flex: none; min-width: 0; height: 28px; display: flex; align-items: center; overflow: hidden; text-decoration: none; white-space: nowrap;
  font: 600 12.5px var(--sans); font-variant-numeric: tabular-nums; box-shadow: inset -2px 0 0 var(--panel) }
.s > span { padding-left: 8px }
.s:last-child { box-shadow: none; border-radius: 0 4px 4px 0 }
.s-accio { background: var(--accio); color: var(--on-fill) } .s-fsp { background: var(--fsp); color: var(--on-fill) }
.s-more { background: var(--accio-more); color: var(--on-more) } .s-both { background: var(--both); color: var(--on-light) }
a.s { cursor: pointer }
.s.hit:hover, .s.hit:focus-visible { filter: brightness(1.1) }
.s:focus-visible { outline: 2px solid var(--fg); outline-offset: 1px; z-index: 1 }
.d-names { grid-area: names; position: relative; height: 32px }
.d-names span { position: absolute; top: 5px; font: 500 12.5px var(--sans); color: var(--fg2); white-space: nowrap }
.d-axis { grid-area: axis; position: relative; height: 22px; border-top: 1px solid var(--line); margin-top: 10px }
.d-axis span { position: absolute; top: 5px; transform: translateX(-50%); font: 11px var(--mono); color: var(--muted); white-space: nowrap }
.d-axis span:first-child { transform: none } .d-axis span:last-child { transform: translateX(-100%) }
.parts { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px 20px }
.parts a { display: grid; gap: 2px; align-content: start; text-decoration: none; padding-top: 10px; border-top: 1px solid var(--line) }
.parts .loc { display: none; height: 4px; background: var(--soft); border-radius: 2px }
.parts .loc i { display: block; height: 4px; background: var(--accio-more); border-radius: 2px }
.p-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 14px }
.p-head b { font-weight: 600 } .p-v { font-weight: 600; font-variant-numeric: tabular-nums } .p-s { color: var(--muted); font-size: 12px }
.p-what { color: var(--fg2); font-size: 13px; line-height: 1.45; margin-top: 4px }
.parts a:hover b { text-decoration: underline; text-underline-offset: 3px }
.more { font-size: 13.5px; font-weight: 500; justify-self: start }
@media (max-width: 700px) {
  .wide-only { display: none }
  .card { padding: 14px 16px }
  .disk { grid-template-columns: minmax(0, 1fr); grid-template-areas: "an" "brk" "abar" "fn" "fbar" "axis" }
  .d-grid, .d-names { display: none }
  .d-name { display: flex; gap: 8px; align-items: baseline }
  .d-fn { margin-top: 14px; margin-bottom: 6px }
  .d-brk { height: 28px; margin-top: 2px }
  .s > span { padding-left: 6px }
  .parts .loc { display: block }
  .parts a { border-top: 0; padding-top: 2px }
}
/* The detail: a line per block on the chart's scale, opening to its tables */
.part-list { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden }
.part-head, .part summary, .part-sum { display: grid; grid-template-columns: minmax(200px, 2fr) minmax(140px, 2fr) 76px 92px 84px; gap: 14px; align-items: center; padding: 10px 16px }
.part-head { font-size: 12px; color: var(--muted); font-weight: 600; border-bottom: 1px solid var(--line) }
.part-head span:nth-child(n+3), .pt-v, .pt-s { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap }
.part-list details.part { background: none; border: 0; border-radius: 0; padding: 0; border-bottom: 1px solid var(--soft) }
.part-list details.part > summary { cursor: pointer; list-style: none; font-size: 14px; font-weight: 400; color: var(--fg); padding: 10px 16px; margin: 0; border: 0 }
.part summary::-webkit-details-marker { display: none }
.part summary b { font-weight: 600 }
.part summary b::before { content: "▸"; display: inline-block; width: 16px; color: var(--muted); font-size: 12px }
.part[open] summary b::before { content: "▾" }
.part summary .sub { padding-left: 16px }
.part summary:hover { background: var(--soft) }
.part summary:focus-visible { outline-offset: -2px }
.pt-track { height: 10px; background: linear-gradient(var(--grid), var(--grid)) 0 50% / 100% 1px no-repeat }
.pt-track i { display: block; height: 10px; border-radius: 0 3px 3px 0 }
.t-accio { background: var(--accio) } .t-more { background: var(--accio-more) } .t-fsp { background: var(--fsp) }
.pt-v { font-weight: 600 } .pt-s { color: var(--fg2) }
.part-sum { font-size: 14px; border-bottom: 1px solid var(--line); border-top: 1px solid var(--line); margin-top: -1px }
.part > .tw { border: 0; border-top: 1px solid var(--soft); border-radius: 0; background: var(--bg); padding-left: 16px; margin: 0 }
.part > .tw table { font-size: 13px } .part > .tw th, .part > .tw td { padding-block: 6px }
.part:target summary { box-shadow: inset 3px 0 0 var(--fg) }
@media (max-width: 700px) {
  .part-head { display: none }
  .part-list details.part > summary, .part-sum { grid-template-columns: 1fr auto auto; gap: 6px 12px; padding: 10px 14px }
  .part summary .pt-name, .part-sum span:first-child { grid-column: 1 / -1 }
  .part summary .pt-track { grid-column: 1 } .part-sum span:nth-child(2) { display: none }
  .part summary .pt-s:last-child, .part-sum .pt-s:last-child { display: none }
  .part summary .pt-s::after, .part-sum .pt-s::after { content: " of accio"; color: var(--muted); font-size: 12px }
  .part-sum .pt-v { grid-column: 2 / -1 }
  .pt-s.none { display: none }
  .part summary .pt-v:has(+ .none) { grid-column: 2 / -1 }
  .part > .tw { padding-left: 0 }
}
#tip { position: fixed; z-index: 20; pointer-events: none; background: var(--fg); color: var(--bg); font-size: 12.5px; line-height: 1.4; padding: 7px 10px; border-radius: 6px; max-width: 340px; box-shadow: 0 4px 16px rgba(0,0,0,.18) }
@media (max-width: 560px) { .score th[scope="row"] { min-width: 150px } h2 { font-size: 20px } }
@media (prefers-reduced-motion: no-preference) { .hit .dot { transition: r .12s } }
</style>
</head>
<body>
<main>
<header class="head">
  <h1>FSP × accio on Ultimate</h1>
  <p class="lede">${ledeText}</p>
  <div class="facts"><span>checkout <b>${esc(meta.head?.slice(0, 10))}</b> · ${num(UNIVERSE)} files${SRC ? ` · ${fbytes(SRC.bytes)}` : ''}</span><span><b>${esc(meta.accioVersion)}</b></span><span><b>${esc(meta.fspVersion)}</b></span>${meta.machine ? `<span>${esc(meta.machine.cpu)}, ${meta.machine.cores} cores, ${meta.machine.memGib} GiB</span>` : ''}<span>${esc(meta.startedAt?.slice(0, 10))}</span>${loadNote ? '<span><a href="#method">measured on a busy machine</a></span>' : ''}</div>
</header>

<nav class="toc" aria-label="Sections of the report">
  ${TOC.map(([id, name]) => `<a href="#${id}">${esc(name)}</a>`).join('')}
</nav>

<div class="sec" id="summary">
  <section>
    <h2>Where each one is ahead</h2>
    <p class="note">The measures that answer the question, both tools on each row’s scale; a heading leads to its section below.</p>
    ${scoreRows(SUMMARY, {head: 'Ahead'})}
  </section>
  ${hasParts ? `<section>
    <h2>The same job takes accio ${gib(SAME.v)} and FSP ${gib(fspAll)} on disk</h2>
    <p class="note">accio’s index is ${gib(ACCIO_ALL)} in all. ${gib(SAME.v)} of it do what FSP’s ${gib(fspAll)} do; the other ${gib(MORE_SUM)} answer what FSP has no request for.</p>
    <div class="card">
      ${diskChart()}
      ${partsList()}
      <a class="more" href="#disk">Every part and its tables<span aria-hidden="true"> →</span></a>
    </div>
  </section>` : ''}
  <section>
    <h2>${pct(noRequest / cov.total)} of what agents ask has no FSP request</h2>
    <p class="note">${num(cov.total)} accio calls by coding agents in ${num(cov.sessions)} sessions in this repository, ${esc(cov.from.slice(0, 10))} to ${esc(cov.to.slice(0, 10))}: uses, subtypes, call paths, tests and change context.${caps ? ' Below, what accio answers that FSP has no request for, timed on this checkout.' : ''}</p>
    <div class="card">
      <div class="legend"><span><span class="key k-both"></span>both tools have a request</span><span><span class="key k-accio"></span>only accio</span></div>
      ${reachBlocks()}
      ${subsLead()}
      ${caps ? capsBrief() : ''}
      <a class="more" href="#beyond">What else accio answers<span aria-hidden="true"> →</span></a>
    </div>
  </section>
</div>

<div class="sec" id="disk">
  <section>
    <h2>Index on disk</h2>
    <p class="note">${hasParts ? 'The two indexes do not hold the same things, so their totals are not a comparison. The first three rows measure the part of accio’s index that does FSP’s job against the whole of FSP’s: in bytes, against the source, and per file.' : 'This run recorded no parts of the indexes: the totals only.'}</p>
    ${scoreRows(ROWS.disk)}
  </section>
  ${hasParts ? `<section>
    <h3>Where the bytes go</h3>
    <p class="note">Each line is a block of the chart in the Summary, at its place on the same scale. Open one for its tables.</p>
    <div class="legend"><span><span class="key k-accio"></span>accio, the same job as FSP</span><span><span class="key k-more"></span>accio, what only it keeps</span><span><span class="key k-fsp"></span>FSP</span></div>
    ${diskDetail()}
    <p class="note">A part is the tables of <code>accio stats --sizes</code> that serve it, scaled to the bytes on disk; a table the searches FSP also runs read counts as the same job, and so do the token tables, the store and the payloads’ root structs. ${split ? '' : 'This accio has no <code>stats --sizes</code>: its checkout records, code graph included, count as the same job. '}The source is the ${num(SRC.files)} tracked files of the checkout, ${fbytes(SRC.bytes)}; the libraries are no share of it. A file hard-linked between homes counts once, as <code>du</code> counts it.</p>
  </section>` : ''}
</div>

<div class="sec" id="build">
  <section>
    <h2>Build and update</h2>
    <p class="note">Each phase ran alone. accio’s build covers more: the checkout plus the sources and class files of ${accioLibs.toLocaleString('en-US')} libraries the project uses (about ${num(libFiles)} files more; ${num(accioFiles)} in all against FSP’s ${num(fspFiles)}).</p>
    ${scoreRows(ROWS.build)}
  </section>
  <div id="fresh">${freshSection().replace(/<h2>/g, '<h3>').replace(/<\/h2>/g, '</h3>')}</div>
</div>

<div class="sec" id="speed">
  <section>
    <h2>Speed</h2>
    <p class="note">accio ran in two forms, kept apart on every row and chart: the CLI as an agent runs it, a process per query, whose time includes starting the process (${floor ? fms(floor.p50) : '–'} for a bare <code>accio --version</code>)${hasServe ? '; and one <code>accio serve</code> process answering every query, a server as FSP is' : ''}.</p>
    ${scoreRows(ROWS.speed)}
  </section>
  <section>
    <h3>How fast each query was answered</h3>
    <p class="note">Every dot is one of the agents’ queries: the median of ${REPS} runs after a warm-up, at the limit the agent asked for. The black tick is the median of the kind. Hover a dot for the query.</p>
    ${hasServe ? tabset('speed-forms', [
      ['Server to server (accio serve)', `<div class="legend"><span><span class="key k-accio"></span>accio serve, one process</span><span><span class="key k-fsp"></span>FSP</span></div><div class="tw">${strip('accio-serve')}</div>`],
      ['As an agent runs it (CLI)', `<div class="legend"><span><span class="key k-accio"></span>accio CLI, a process per query</span><span><span class="key k-fsp"></span>FSP</span></div><div class="tw">${strip('accio')}</div>`],
    ], ['serve', 'cli']) : `<div class="legend"><span><span class="key k-accio"></span>accio CLI, a process per query</span><span><span class="key k-fsp"></span>FSP</span></div><div class="tw">${strip('accio')}</div>`}
  </section>
</div>

<div class="sec" id="answers">
  <section>
    <h2>Answers</h2>
    ${scoreRows(ROWS.answers)}
  </section>
  <section>
    <h3>Which queries each answered in full</h3>
    <p class="note">One square per query, graded against every line or file that truly matches.${byDesignQs.length ? ` The lines and files under OpenSpec’s archive, which accio leaves out by design and names in its note, count for neither tool (${byDesignQs.length} queries; Details lists them).` : ''} FSP could not run ${failed('fsp').length} queries; <a href="#details-gaps">Details</a> says why for each.</p>
  <div class="legend"><span><span class="cell full"></span>every match found</span><span><span class="cell part"></span>some matches missed</span><span><span class="cell fail"></span>could not run</span><span><span class="cell empty"></span>nothing to find</span><span>filled in the tool’s color</span></div>
  <div class="cells-wrap">${cells()}</div>
  </section>
  <section>
    <h3>Names declared outside source code</h3>
    <p class="note">Agents here also look up registry keys, plugin extension points and actions, Starlark functions and Bazel targets. accio reads <code>registry.properties</code>, plugin descriptors and BUILD files as the platform and Bazel do. FSP’s declaration index covers source languages, so the agent falls back to a text search and reads every mention.</p>
    <div class="legend"><span><span class="mk mk-first mk-accio"></span>first result</span><span><span class="mk mk-found mk-accio"></span>found, not first</span><span><span class="mk mk-miss"></span>not found</span><span><span class="lbar" style="width:28px"></span>&nbsp;lines of a text search, log scale</span></div>
    ${declMatrix()}
  </section>
</div>

<div class="sec" id="beyond">
  <h2>Beyond FSP</h2>
  <section>
    <h3>What agents ask for</h3>
    <p class="note">${num(cov.total)} accio calls by coding agents in ${num(cov.sessions)} sessions in this repository, ${esc(cov.from.slice(0, 10))} to ${esc(cov.to.slice(0, 10))}, from the Claude Code session files. <b>${pc(noRequest / cov.total)}</b> of them ask for uses, subtypes, call paths, tests or change context, which FSP has no request for.</p>
    <div class="legend"><span><span class="key both"></span>both tools have a request</span><span><span class="key k-accio"></span>only accio</span></div>
    <div class="tw">${R.svg}</div>
    <details><summary>Show the numbers</summary><div class="tw">${R.table}</div></details>
    <p class="note"><b>This is the share of accio’s vocabulary that FSP has no request for, not the share of work an agent cannot do with FSP.</b> These are calls made to accio, so they show what agents use, not what FSP would be asked for if it were the only tool: without <code>references</code> the agent searches the name as text and reads the lines${SUBS ? ', which the next part measures' : ''}. FSP’s semantic search ranks by BM25 alone in this release (no embedding model).</p>
  </section>
  ${subsSection().replace(/<h2>/g, '<h3>').replace(/<\/h2>/g, '</h3>')}
  ${libsSection().replace(/<h2>/g, '<h3>').replace(/<\/h2>/g, '</h3>')}
  ${capsSection().replace(/<h2>/g, '<h3>').replace(/<\/h2>/g, '</h3>')}
</div>

<div class="sec" id="details">
  <h2>Details</h2>
  ${tabset('details', [
    ['How it was measured', `${loadNote}<div class="method">  <ul>
        <li><b>Builds.</b> Each phase ran alone on worktrees of the Branch Deck pool at one commit: <code>accio index</code> with an empty <code>ACCIO_HOME</code>; <code>fsp-server</code> over stdio with an empty <code>FSP_DATA_DIR</code>, default settings (watcher, declaration index, BM25 semantic index), timed from <code>initialize</code> to <code>workspace/indexReady</code>. Before each build the tracked files of its checkout were read once, so every build starts with them in memory, whichever ran first. CPU time is the rusage of <code>/usr/bin/time -l</code> around each tool, its children included. Memory is the resident size of the process tree, sampled every 250 ms. Resident memory is measured idle, after a few queries${B['accio-resident']?.watchers?.length ? `; accio’s per-worktree watchers held ${B['accio-resident'].watchers.map(w => fbytes(w.rssKb * 1024)).join(' and ')}` : ''}.</li>
        <li><b>Queries.</b> The 160 text, regex, file and symbol searches of the November 11 comparison with JetBrains MCP, from Claude Code sessions in this repository. ${REPS} timed runs after a warm-up; a grading run at limit 500.${hasServe ? ' accio ran twice: as the CLI an agent runs (a process per query) and as one <code>accio serve</code> process; both give the same answers (step 15 checks it). <code>accio serve</code> got <code>init</code> with <code>reports_writes</code>, since the run writes no file: a query takes the watcher’s state without the strict wait, as FSP answers a request without <code>highWaterMark</code>.' : ''} The truth for text is every line that matches in the files either tool returned or that are named like the query; for files, every tracked or untracked file that matches the glob.</li>
        <li><b>Translation.</b> FSP gets the meaning of the query: the case rule through <code>isCaseSensitive</code>, directory scopes as <code>dirs</code>, other scopes as <code>includes</code>/<code>excludes</code>, a bare glob of accio (<code>Foo*</code>, the file name anywhere) as <code>**/Foo*</code>. A query FSP cannot express in one request is sent as written or counted as not run; nothing is filtered on the client.</li>
        <li><b>FSP partial answers.</b> ${fspPartial.length} queries scoped to directories this checkout does not have: FSP scanned and said <code>partial</code>; the answers are graded like any other.</li>
        <li><b>Not compared.</b> The corpus’s 30 references, semantic and context queries (no FSP request, or BM25 only); answer size (accio prints text for an agent, FSP returns JSON for a client).</li>
        <li><b>Reproduce.</b> <a href="https://github.com/develar/search-bench#fsp--accio">develar/search-bench</a>: <code>bun fsp-bench.mjs --a &lt;worktree&gt; --b &lt;worktree&gt;</code> runs every step, then checks the data and this page’s numbers (step 15).</li>
      </ul></div>`],
    ['Misses, query by query', `  <div class="cols">
    <div><h3>accio missed matches</h3>${accioMiss.length ? `<ul class="gaps">${gapList(accioMiss, 'accio')}</ul>` : '<p class="note">None.</p>'}
    ${byDesignQs.length ? `<h3>Left out by design, counted for neither</h3><ul class="gaps">${byDesignQs.map(g => `<li><span class="kchip">${esc(g.kind)}</span><code>${esc(String(g.q).slice(0, 70))}</code>${g.scopes?.length ? ` <span class="scope">in ${esc(g.scopes.join(' ').slice(0, 70))}</span>` : ''}<div class="why">${g.byDesign.lines ? `${g.byDesign.lines} lines in ${g.byDesign.files} files` : `${g.byDesign.files} files`} of ${esc(g.byDesign.what)}, e.g. ${esc(String(g.byDesign.sample[0]))}</div></li>`).join('')}</ul>
    <p class="note">accio leaves <code>openspec/changes/archive/</code> out unless the scope names it (decision 2026-11-10-openspec-archive-is-history): the archive is the history of closed changes, not the code. Its answer names the files left out in a note (<a href="https://github.com/JetBrains/accio/issues/1312">accio#1312</a>) and, in JSON, in <code>left_out</code> with the reason, the scope that searches them and their counts (<a href="https://github.com/JetBrains/accio/issues/1467">accio#1467</a>). FSP searches the archive and returns these lines; they are neither its hits nor accio’s misses.</p>` : ''}</div>
    <div><h3>FSP could not run</h3><ul class="gaps">${gapList(failed('fsp'), 'fsp')}</ul><p class="note">Sent as the agent wrote them; nothing was worked around on the client.</p></div>
`],
    ['Speed tables', `${hasServe ? `<div class="tw">${speedTable('accio-serve')}</div>` : ''}<div class="tw">${speedTable('accio')}</div>`],
  ], ['method', 'gaps', 'speed-tables'])}
</div>
</main>
<div id="tip" hidden></div>
<script type="application/json" id="marks">${JSON.stringify(DATA).replace(/</g, '\\u003c')}</script>
<script>
(() => {
  // Tabs inside sections. A hash that names a panel, or anything inside one, selects it; a <details> opens.
  const sets = [...document.querySelectorAll('.tabset')].map(el => {
    const tabs = [...el.querySelector('.tabs').children]
    const panels = tabs.map(t => document.getElementById(t.getAttribute('aria-controls')))
    const select = (i, focus) => tabs.forEach((t, j) => {
      t.setAttribute('aria-selected', i === j)
      t.tabIndex = i === j ? 0 : -1
      panels[j].hidden = i !== j
      if (i === j && focus) t.focus()
    })
    el.querySelector('.tabs').addEventListener('click', e => {
      const i = tabs.indexOf(e.target.closest('[role=tab]'))
      if (i < 0) return
      e.preventDefault()
      select(i)
      history.replaceState(null, '', tabs[i].getAttribute('href'))
    })
    el.querySelector('.tabs').addEventListener('keydown', e => {
      const i = tabs.indexOf(document.activeElement)
      const n = {ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1}[e.key]
      if (i < 0 || n == null) return
      e.preventDefault()
      select((n + tabs.length) % tabs.length, true)
    })
    return {panels, select}
  })
  const route = () => {
    let el = null
    try { el = document.getElementById(decodeURIComponent(location.hash.slice(1))) } catch {}
    if (!el) return
    for (const s of sets) {
      const i = s.panels.findIndex(p => p.contains(el))
      if (i >= 0) s.select(i)
    }
    if (el.tagName === 'DETAILS') el.open = true
    el.scrollIntoView({block: el.tagName === 'DETAILS' ? 'center' : 'start'})
  }
  window.addEventListener('hashchange', route)
  route()
  // The section links: the one of the section on the screen is marked.
  const links = [...document.querySelectorAll('.toc a')]
  const secs = links.map(a => document.getElementById(a.getAttribute('href').slice(1)))
  const mark = () => {
    let cur = 0
    secs.forEach((sec, i) => { if (sec && sec.getBoundingClientRect().top < 120) cur = i })
    links.forEach((a, i) => a.setAttribute('aria-current', i === cur))
    const a = links[cur], bar = a?.parentElement
    if (a && (a.offsetLeft < bar.scrollLeft || a.offsetLeft + a.offsetWidth > bar.scrollLeft + bar.clientWidth)) bar.scrollLeft = a.offsetLeft - 16
  }
  addEventListener('scroll', mark, {passive: true})
  mark()
  const D = JSON.parse(document.getElementById('marks').textContent)
  const NS = 'http://www.w3.org/2000/svg'
  const el = (name, attrs, parent) => { const e = document.createElementNS(NS, name); for (const k in attrs) e.setAttribute(k, attrs[k]); parent.appendChild(e); return e }
  const tool = t => (t === 'accio' ? 'accio' : 'FSP')
  for (const g of document.querySelectorAll('g.lane-dots')) {
    const y = g.dataset.y, t = g.dataset.t
    for (const [x, qid, label] of D.lanes[g.dataset.lane]) {
      const h = el('g', {class: 'hit', tabindex: '0', 'data-tip': qid + ' · ' + (g.dataset.name || tool(t)) + ' · ' + label + ' · ' + D.q[qid]}, g)
      el('circle', {cx: x, cy: y, r: 12, fill: 'transparent'}, h)
      el('circle', {cx: x, cy: y, r: 4, class: 'dot d-' + t}, h)
    }
  }
  for (const svg of document.querySelectorAll('svg.cells')) {
    const t = svg.dataset.t
    D.cells[svg.dataset.cells].forEach(([st, qid, what], i) => {
      const x = i * 14
      const h = el('g', {class: 'hit', tabindex: '0', 'data-tip': qid + ' · ' + tool(t) + ' · ' + what + ' · ' + D.q[qid]}, svg)
      el('rect', {x, y: 0, width: 12, height: 12, rx: 2, class: 'c-' + st + ' c-' + t}, h)
      if (st === 'fail') el('path', {d: 'M' + (x + 3) + ' 3l6 6M' + (x + 9) + ' 3l-6 6', class: 'x'}, h)
    })
  }
  const tip = document.getElementById('tip')
  const show = (el, x, y) => {
    tip.textContent = el.getAttribute('data-tip')
    tip.hidden = false
    const r = tip.getBoundingClientRect()
    tip.style.left = Math.min(window.innerWidth - r.width - 8, Math.max(8, x + 14)) + 'px'
    tip.style.top = Math.max(8, y - r.height - 12) + 'px'
  }
  const hide = () => { tip.hidden = true }
  for (const el of document.querySelectorAll('[data-tip]')) {
    el.addEventListener('pointermove', e => show(el, e.clientX, e.clientY))
    el.addEventListener('pointerleave', hide)
    el.addEventListener('focus', () => { const r = el.getBoundingClientRect(); show(el, r.left + r.width / 2, r.top) })
    el.addEventListener('blur', hide)
  }
})()
</script>
</body>
</html>
`
await Bun.write(opts.out, html)
// The numbers of the scorecard beside the page: step 15 checks them against the raw data.
const numbersFile = opts.out.replace(/\.html$/, '') + '.numbers.json'
const seen = new Set()
const NUMBERS = Object.values(ROWS).flatMap(gs => gs.flatMap(g => g.rows.map(r => ({group: g.group, label: r.label, a: r.a, f: r.f})))).filter(r => !seen.has(r.label) && seen.add(r.label))
await Bun.write(numbersFile, JSON.stringify(NUMBERS, null, 1))
console.log(`-> ${opts.out} (${Buffer.byteLength(html)} bytes), ${numbersFile}`)
