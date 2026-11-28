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
import {partBytes} from './lib/disk.mjs'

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
// The index on disk by what it holds (`parts`, step 7): accio's checkout apart from its libraries, the files of the
// home every root shares counted to the checkout, and both set against the tracked source of the checkout.
const AP = AC.parts
const FP = FC.parts
const hasParts = !!(AP && FP && (AC.checkout ?? FC.checkout))
const acLib = partBytes(AP, 'libraries')
const acCheckout = partBytes(AP, 'checkout') + partBytes(AP, 'shared')
const acDense = AP?.['checkout.dense'] ?? 0
const fspAll = partBytes(FP)
const SRC = AC.checkout ?? FC.checkout
// The checkout's files in accio's count, from the build without libraries; without that build, the files of the
// checkout (the universe of the grading), said so on the row.
const nolibsFiles = Number(/files\s+(\d+)/.exec(B['accio-cold-nolibs']?.stats ?? '')?.[1]) || null
const checkoutFiles = nolibsFiles ?? UNIVERSE
const fspDense = FC.capabilities?.semanticSearchProvider?.dense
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
const archiveMiss = grades.filter(g => (tl(g, 'accio')?.missed ?? []).some(m => m.includes('openspec/changes/archive/')))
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

// --- the scorecard: one metric per row, both tools on the row's own scale, the better one named
const SCORE = [
  {group: 'Build the index', rows: [
    {label: 'Cold build', a: AC.wallMs / 1000, f: readyMs(FC) / 1000, fmt: fsec, better: 'lower', note: `accio also indexes ${accioLibs.toLocaleString('en-US')} libraries`},
    {label: 'CPU time', a: (AC.userS + AC.sysS) / 60, f: FC.cpuS / 60, fmt: v => `${v.toFixed(1)} min`, better: 'lower'},
    {label: 'Index on disk', a: AC.homeBytes, f: FC.dataDirBytes, fmt: fbytes, better: 'lower', note: hasParts ? `of accio’s, ${fbytes(acLib)} are its libraries` : null},
    {label: 'Peak memory while building', a: AC.peakTreeRssKb * 1024, f: FC.peakTreeRssKb * 1024, fmt: fbytes, better: 'lower'},
    {label: 'Restart, nothing changed', a: B['accio-noop'].wallMs / 1000, f: readyMs(B['fsp-hot']) / 1000, fmt: fsec, better: 'lower'},
  ]},
  ...(hasParts ? [{group: 'Index on disk, the checkout alone', rows: [
    {label: 'Index of the checkout', a: acCheckout, f: fspAll, fmt: fbytes, better: 'lower', note: 'accio less its libraries; the files its home shares count here'},
    {label: 'Less accio’s embeddings', a: acCheckout - acDense, f: fspAll, fmt: fbytes, better: 'lower', note: fspDense === false ? 'FSP builds none (dense: false)' : 'the rows of semantic search'},
    {label: 'Share of the source', a: acCheckout / SRC.bytes, f: fspAll / SRC.bytes, fmt: v => `${Math.round(100 * v)}%`, better: 'lower', note: `of ${fbytes(SRC.bytes)} in ${num(SRC.files)} tracked files`},
    {label: 'Per indexed file', a: acCheckout / checkoutFiles, f: fspAll / fspFiles, fmt: fsmall, better: 'lower', note: nolibsFiles ? `accio indexes ${num(checkoutFiles)} files, FSP ${num(fspFiles)}` : `accio per file of the checkout (${num(checkoutFiles)}), FSP per file it indexes (${num(fspFiles)})`},
  ]}] : []),
  {group: 'Add a worktree', rows: [
    {label: 'Until it is served', a: B['accio-second'].wallMs / 1000, f: readyMs(B['fsp-second']) / 1000, fmt: fsec, better: 'lower', note: 'FSP seeded from the first worktree (copyOf)'},
    {label: 'Disk it adds', a: B['accio-second'].homeBytes - B['accio-noop'].homeBytes, f: B['fsp-second'].dataDirBytes - B['fsp-hot'].dataDirBytes, fmt: fbytes, better: 'lower'},
    {label: 'Memory, two worktrees open', a: B['accio-resident'].two.rssKb * 1024, f: B['fsp-resident'].two.rssKb * 1024, fmt: fbytes, better: 'lower', note: 'accio: one watcher each; FSP: one server'},
  ]},
  ...(B['accio-cold-nolibs'] ? [{group: 'Build the checkout alone (accio without libraries)', rows: [
    {label: 'Cold build, checkout only', a: B['accio-cold-nolibs'].wallMs / 1000, f: readyMs(FC) / 1000, fmt: fsec, better: 'lower', note: 'ACCIO_NO_LIBS=1: the files FSP indexes'},
    {label: 'Index on disk, checkout only', a: B['accio-cold-nolibs'].homeBytes, f: FC.dataDirBytes, fmt: fbytes, better: 'lower'},
    {label: 'Peak memory, checkout only', a: B['accio-cold-nolibs'].peakTreeRssKb * 1024, f: FC.peakTreeRssKb * 1024, fmt: fbytes, better: 'lower'},
  ]}] : []),
  {group: 'Answer a search (median)', rows: speed.map(s => ({label: KIND[s.k], a: s.accio.p50, f: s.fsp.p50, fmt: fms, better: 'lower', note: s.k === 'text' ? 'accio as an agent runs it: a process per query' : null}))},
  ...(hasServe ? [{group: 'Answer a search, server to server (median)', rows: serveSpeed.map(s => ({label: `${KIND[s.k]}, accio serve`, a: s.serve.p50, f: s.fsp.p50, fmt: fms, better: 'lower', note: s.k === 'text' ? 'one accio serve process, as FSP is one server' : null}))
    .concat(B['accio-serve-resident'] ? [{label: 'Memory, two worktrees, accio serve', a: B['accio-serve-resident'].two.rssKb * 1024, f: B['fsp-resident'].two.rssKb * 1024, fmt: fbytes, better: 'lower'}] : [])}] : []),
  {group: 'Answers', rows: [
    {label: 'Text and regex recall', a: recallOf('accio', ['text', 'regex']), f: recallOf('fsp', ['text', 'regex']), fmt: pc, better: 'higher', max: 1, note: archiveMiss.length ? `accio skips OpenSpec’s archive (${archiveMiss.length} queries)` : null},
    {label: 'File name recall', a: recallOf('accio', ['file']), f: recallOf('fsp', ['file']), fmt: pc, better: 'higher', max: 1},
    {label: 'Queries it could run', a: graded.length - failed('accio').length, f: graded.length - failed('fsp').length, fmt: v => `${v} of ${graded.length}`, better: 'higher', max: graded.length},
    {label: 'Declarations outside code found', a: structFound('accio'), f: structFound('fspSymbol'), fmt: v => `${v} of ${structure.length}`, better: 'higher', max: structure.length, note: 'registry keys, extension points, actions, Bazel'},
  ]},
]

// What each index holds on disk, part by part: the rows the scorecard sums.
const PARTS = {
  accio: [
    ['checkout.shard', 'Records of the checkout: symbols, imports, call sites'], ['checkout.bm25', 'BM25 documents of the checkout'],
    ['checkout.dense', 'Embeddings of the checkout (semantic search)'], ['checkout.other', 'Other files of the checkout'],
    ['shared.history', 'Commit history corpus (search over history), one per repository'], ['shared.token-tables', 'Token tables of the files the index leaves out'],
    ['shared.models', 'Embedding model'], ['shared.store', 'Store of generations'], ['shared.other', 'Other shared files'],
    ['libraries.shard', 'Records of the libraries'], ['libraries.bm25', 'BM25 documents of the libraries'], ['libraries.dense', 'Embeddings of the libraries'], ['libraries.other', 'Other files of the libraries'],
  ],
  fsp: [['rocks', 'RocksDB store (rocks/)'], ['paths', 'Path table (paths/)'], ['other', 'Other files']],
}
function partsTable() {
  // A part under 0.5% of the source joins one "smaller parts" row of its group; a library is no share of the source.
  const small = b => b < 0.005 * SRC.bytes
  const share = (b, ofSource) => (ofSource ? pc(b / SRC.bytes) : '–')
  const tr = (tool, label, b, ofSource, cls = '') => `<tr${cls}><td>${tool}</td><th scope="row">${esc(label)}</th><td class="r">${fbytes(b)}</td><td class="r">${share(b, ofSource)}</td></tr>`
  const group = (tool, parts, defs, ofSource, sumLabel, sum) => {
    const big = defs.filter(([k]) => parts[k] && !small(parts[k]))
    const rest = defs.filter(([k]) => parts[k] && small(parts[k]))
    const restBytes = rest.reduce((a, [k]) => a + parts[k], 0)
    return big.map(([k, label]) => tr(tool, label, parts[k], ofSource)).join('')
      + (rest.length ? tr(tool, `Smaller parts: ${rest.map(([, l]) => l.replace(/ \(.*\)$/, '').toLowerCase()).join(', ')}`, restBytes, ofSource) : '')
      + tr(tool, sumLabel, sum, ofSource, ' class="sum"')
  }
  return `<details><summary>What each index holds on disk</summary><div class="tw"><table><thead><tr><th>Tool</th><th>Part</th><th class="r">On disk</th><th class="r">Of the source</th></tr></thead><tbody>
    ${group('accio', AP, PARTS.accio.filter(([k]) => !k.startsWith('libraries')), true, 'The checkout', acCheckout)}
    ${group('accio', AP, PARTS.accio.filter(([k]) => k.startsWith('libraries')), false, `${accioLibs.toLocaleString('en-US')} libraries, about ${num(libFiles)} files`, acLib)}
    ${group('FSP', FP, PARTS.fsp, true, 'The checkout', fspAll)}
  </tbody></table></div><p class="note">The source is the ${num(SRC.files)} tracked files of the checkout, ${fbytes(SRC.bytes)}; each tool also skips some (binary, too large) and accio indexes untracked files too. A file hard-linked between homes counts once, as <code>du</code> counts it. accio’s library shard is the one of <code>@lib/&lt;name&gt;</code>.</p></details>`
}

// accio's own meter of the cold build (`accio stats --sizes`): per tier and archive kind, its largest tables; a table
// under 1% of all archives joins its group's rest, a group under 0.5% the last row.
function sizesTable(sizes) {
  const total = sizes.reduce((a, g) => a + g.payload, 0)
  const TOP = 4
  const cell = b => `<td class="r">${fbytes(b)}</td><td class="r">${pc(b / total)}</td>`
  const groups = sizes.filter(g => g.payload > 0).sort((a, b) => b.payload - a.payload)
  const big = groups.filter(g => g.payload >= 0.005 * total)
  const small = groups.filter(g => g.payload < 0.005 * total)
  const rows = big.map(g => {
    const top = g.tables.filter(t => t.bytes >= 0.01 * total).slice(0, TOP)
    const rest = g.payload - top.reduce((a, t) => a + t.bytes, 0)
    return `<tr class="sum"><th scope="row">${esc(g.tier)} ${esc(g.kind)}</th><td class="r">${num(g.archives)}</td>${cell(g.payload)}</tr>`
      + top.map(t => `<tr><th scope="row"><code>${esc(t.name)}</code></th><td></td>${cell(t.bytes)}</tr>`).join('')
      + (rest && top.length ? `<tr><th scope="row">the other tables, root structs and padding</th><td></td>${cell(rest)}</tr>` : '')
  }).join('') + (small.length ? `<tr class="sum"><th scope="row">${esc(small.map(g => `${g.tier} ${g.kind}`).join(', '))}</th><td class="r">${num(small.reduce((a, g) => a + g.archives, 0))}</td>${cell(small.reduce((a, g) => a + g.payload, 0))}</tr>` : '')
  return `<details><summary>Where accio’s bytes go, by its own meter</summary><div class="tw"><table><thead><tr><th>Tier and kind, table</th><th class="r">Archives</th><th class="r">Bytes</th><th class="r">Of the archives</th></tr></thead><tbody>${rows}</tbody></table></div><p class="note">From <code>accio stats --sizes</code> after the cold build: the payload of every shard (<code>shard</code>), BM25 (<code>bm25</code>) and embedding (<code>dense</code>) archive, ${fbytes(total)} in all, without the files the home shares; <code>--format json</code> lists every table. Step 15 checks it against the files on disk.</p></details>`
}

function scorecard() {
  const W = 300 // bar track width in px of the SVG
  const rows = []
  for (const grp of SCORE) {
    rows.push(`<tr class="grp"><th colspan="3" scope="colgroup">${esc(grp.group)}</th></tr>`)
    for (const r of grp.rows) {
      const max = r.max ?? Math.max(r.a, r.f)
      const same = Math.abs(r.a - r.f) <= (r.max ? 0.005 * r.max : 0.02 * max)
      const win = same ? null : (r.better === 'lower') === (r.a < r.f) ? 'accio' : 'fsp'
      const chip = !win ? '<span class="chip even">even</span>'
        : `<span class="chip"><span class="key k-${win}"></span>${win === 'accio' ? 'accio' : 'FSP'} <b>${r.better === 'lower' ? fx(ratio(r.a, r.f)) : r.max === 1 ? `+${Math.round(100 * Math.abs(r.a - r.f))} pt` : `+${Math.abs(r.a - r.f)}`}</b></span>`
      const bar = (t, v, y) => {
        const w = Math.max(2, (v / max) * W)
        const tip = `${t === 'accio' ? 'accio' : 'FSP'} · ${r.label}: ${r.fmt(v)}`
        return `<g class="hit" tabindex="0" data-tip="${esc(tip)}"><rect x="0" y="${y - 6}" width="${W + 90}" height="14" fill="transparent"/>
          <path class="b-${t}" d="M0 ${y - 5}h${Math.max(0, w - 4)}a4 4 0 0 1 4 4v2a4 4 0 0 1 -4 4h-${Math.max(0, w - 4)}z"/>
          <text x="${w + 6}" y="${y + 4}" class="val">${esc(r.fmt(v))}</text></g>`
      }
      rows.push(`<tr><th scope="row">${esc(r.label)}${r.note ? `<span class="sub">${esc(r.note)}</span>` : ''}</th>
        <td class="bars"><svg viewBox="0 0 ${W + 90} 30" class="pair-svg" role="img" aria-label="${esc(`${r.label}: accio ${r.fmt(r.a)}, FSP ${r.fmt(r.f)}`)}">${bar('accio', r.a, 8)}${bar('fsp', r.f, 22)}</svg></td>
        <td class="win">${chip}</td></tr>`)
    }
  }
  return `<div class="tw score"><table><thead><tr><th>What it costs or does</th><th><span class="lg"><span class="key k-accio"></span>accio</span> <span class="lg"><span class="key k-fsp"></span>FSP</span></th><th>Better</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`
}

// --- speed: one lane per tool per kind, log scale, medians labeled
function strip() {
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
      const key = `${s.k}-${t}`
      DATA.lanes[key] = s.v.map(g => [Math.round(x(tl(g, t).ms) * 10) / 10, g.qid, fms(tl(g, t).ms)])
      out.push(`<g class="lane-dots" data-lane="${key}" data-y="${y}" data-t="${t}"></g>`)
      const m = s[t].p50
      out.push(`<line x1="${x(m)}" x2="${x(m)}" y1="${y - 10}" y2="${y + 10}" class="med"/><text x="${x(m) + 6}" y="${y - 6}" class="medv">${fms(m)}</text>`)
    }
    out.push(`<text x="${left - 10}" y="${gy + laneH / 2 + 4}" class="lane" text-anchor="end">accio</text><text x="${left - 10}" y="${gy + laneH * 1.5 + 4}" class="lane" text-anchor="end">FSP</text>`)
  })
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Time of every query by kind, accio and FSP, log scale">${out.join('')}</svg>`
}
const speedTable = () => `<table><thead><tr><th>Kind</th><th class="r">Queries</th><th class="r">accio p50</th><th class="r">accio p90</th><th class="r">FSP p50</th><th class="r">FSP p90</th></tr></thead><tbody>${speed.map(s => `<tr><th scope="row">${KIND[s.k]}</th><td class="r">${s.n}</td><td class="r">${fms(s.accio.p50)}</td><td class="r">${fms(s.accio.p90)}</td><td class="r">${fms(s.fsp.p50)}</td><td class="r">${fms(s.fsp.p90)}</td></tr>`).join('')}</tbody></table>`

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
      <td class="r">${t(appear)}</td><td class="r">${t(gone)}</td><td class="r">${l.readyMs == null ? '–' : fsec(l.readyMs / 1000)}</td>
      <td class="r">${l.peakRssKb ? fbytes(l.peakRssKb * 1024) : '–'}</td><td class="r">${l.diskBytes?.[0] != null && l.diskBytes?.[1] != null ? fbytes(Math.abs(l.diskBytes[1] - l.diskBytes[0])) : '–'}</td></tr>`
  })).join('')
  return `<section>
  <h2>When files change</h2>
  <p class="note">The time from a write on the disk to the first right answer, each tool with a change of its own. accio answers from the disk at the time of the query; FSP keeps its index current with a file watcher, and a request may carry a high water mark to wait for every earlier change. A bar is on a log scale; <b>stale</b> is still wrong after ${fms(fresh.waitMs)}.</p>
  <div class="tw"><table class="decl"><thead><tr><th>Tool</th>${kindsOf.map(k => `<th>${esc({text: 'Text', file: 'File name', symbol: 'Declaration'}[k] ?? k)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>
  ${moves.length ? `<h3>Moving the checkout ${esc(fresh.move.spec)}: ${num(fresh.move.changedFiles)} files change</h3>
  <p class="note"><code>${esc(fresh.move.onlyRev)}</code> exists only in the older tree, <code>${esc(fresh.move.onlyHead)}</code> only at HEAD. One tool ran at a time; the time is from the start of <code>git checkout</code>.</p>
  <div class="tw"><table><thead><tr><th>Tool</th><th class="r">Old file appears</th><th class="r">New file gone</th><th class="r">Index ready</th><th class="r">Peak memory</th><th class="r">Disk change</th></tr></thead><tbody>${moveRows}</tbody></table></div>` : ''}
</section>`
}

// --- library declarations: accio indexes the libraries of the build, FSP the checkout
function libsSection() {
  if (!libProbes) return ''
  const rows = libProbes.probes.map(p => `<tr><th scope="row"><code>${esc(p.name)}</code><span class="sub">${p.source === 'agent session' ? `asked by agents ${p.calls}×` : 'sample'}</span></th>
    <td>${p.accio.first ? `<span class="mk mk-first mk-accio"></span><code class="path">${esc(p.accio.first.file)}:${p.accio.first.line}</code><span class="sub">${fms(p.accio.ms)}</span>` : `<span class="mk mk-miss"></span>no library hit`}</td>
    <td><span class="mk mk-miss"></span>${p.fsp.symbolHits ? `${p.fsp.symbolHits} declarations of the simple name in the checkout` : 'nothing'}<span class="sub">text search: ${num(p.fsp.textFiles)}${p.fsp.textCut ? '+' : ''} files mention it</span></td></tr>`).join('')
  const L = cov.library
  return `<section>
  <h2>Declarations in libraries</h2>
  <p class="note">accio also indexes the sources and class files of the ${accioLibs.toLocaleString('en-US')} libraries the build uses, so a question about a library type lands on its declaration. FSP indexes the search folders, so the agent gets the checkout’s uses at best.${L ? ` In the session files, ${num(L.anyTotal)} of ${num(cov.total)} accio calls had a library hit and ${num(L.firstTotal)} a library hit first.` : ''}</p>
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

// --- the gaps, as short lists
const gapList = (list, t) => list.map(g => {
  const x = tl(g, t)
  const why = x.outcome === 'unsupported' || x.outcome === 'error' ? esc(x.error) : `found ${x.grade?.hits ?? 0} of ${g.truth}; missed ${esc((x.missed ?? []).slice(0, 1).join(''))}${x.missedCount > 1 ? ` and ${x.missedCount - 1} more` : ''}`
  return `<li><span class="kchip">${esc(g.kind)}</span><code>${esc(String(g.q).replace(/\n/g, '⏎').slice(0, 70))}</code>${g.scopes?.length ? ` <span class="scope">in ${esc(g.scopes.join(' ').slice(0, 70))}</span>` : ''}<div class="why">${why}</div></li>`
}).join('')
const fspPartial = grades.filter(g => tl(g, 'fsp')?.outcome === 'partial')

const R = reach()
const loadNote = loadP50 > 8 ? `<p class="warn"><b>Measured on a busy laptop.</b> Other work kept the load average near ${loadP50.toFixed(0)} while the queries ran and 30–75 during the builds. Both tools ran under the same load and in alternating order, so the comparison holds; absolute times on a quiet machine are lower.</p>` : ''

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="claude:viewport-fit-sides" content="cover">
<title>FSP × accio on Ultimate</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap">
<style>
/* Layout: one reading column; a scorecard answers the question, each section below shows one chart and its numbers. */
:root {
  --bg: #f6f7f9; --panel: #ffffff; --fg: #15171a; --fg2: #555c66; --muted: #7a818c; --line: #e4e7eb; --soft: #eef0f3;
  --accio: #257de0; --accio-wash: rgba(37,125,224,.22); --fsp: #f47230; --fsp-wash: rgba(244,114,48,.24);
  --both: #aeb5bf; --crit: #dc3c3d; --on-fill: #ffffff; --on-light: #15171a;
  --sans: Inter, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg: #111316; --panel: #191b1f; --fg: #eceef1; --fg2: #b3b9c2; --muted: #8b929c; --line: #2c3036; --soft: #23262b;
  --accio: #338ced; --accio-wash: rgba(51,140,237,.28); --fsp: #e76624; --fsp-wash: rgba(231,102,36,.3);
  --both: #59606a; --crit: #ff6b6b; --on-fill: #ffffff; --on-light: #ffffff; color-scheme: dark } }
:root[data-theme="dark"] {
  --bg: #111316; --panel: #191b1f; --fg: #eceef1; --fg2: #b3b9c2; --muted: #8b929c; --line: #2c3036; --soft: #23262b;
  --accio: #338ced; --accio-wash: rgba(51,140,237,.28); --fsp: #e76624; --fsp-wash: rgba(231,102,36,.3);
  --both: #59606a; --crit: #ff6b6b; --on-fill: #ffffff; --on-light: #ffffff; color-scheme: dark }
* { box-sizing: border-box }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 var(--sans); -webkit-font-smoothing: antialiased;
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); padding-block: 40px 64px }
main { max-width: 960px; margin: 0 auto; display: grid; gap: 56px }
h1, h2, h3 { text-wrap: balance; margin: 0; line-height: 1.2; letter-spacing: -.01em }
h1 { font-size: clamp(30px, 5vw, 44px); font-weight: 700; letter-spacing: -.02em }
h2 { font-size: 22px; font-weight: 650 }
h3 { font-size: 15px; font-weight: 600 }
p { margin: 0; max-width: 70ch }
a { color: var(--accio) }
section { display: grid; gap: 16px; min-width: 0 }
.lede { font-size: 17px; color: var(--fg2); max-width: 66ch }
.facts { display: flex; flex-wrap: wrap; gap: 6px 20px; color: var(--muted); font-size: 13px }
.facts b { color: var(--fg2); font-weight: 500 }
.warn { font-size: 13.5px; color: var(--fg2); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; max-width: none }
.head { display: grid; gap: 16px }
.key { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px }
.k-accio { background: var(--accio) } .k-fsp { background: var(--fsp) }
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
.hit:focus-visible { outline: 2px solid var(--accio); outline-offset: 2px }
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
#tip { position: fixed; z-index: 20; pointer-events: none; background: var(--fg); color: var(--bg); font-size: 12.5px; line-height: 1.4; padding: 7px 10px; border-radius: 6px; max-width: 340px; box-shadow: 0 4px 16px rgba(0,0,0,.18) }
@media (max-width: 560px) { .score th[scope="row"] { min-width: 150px } h2 { font-size: 20px } }
@media (prefers-reduced-motion: no-preference) { .hit .dot { transition: r .12s } }
</style>
</head>
<body>
<main>
<header class="head">
  <h1>FSP × accio on Ultimate</h1>
  <p class="lede">Two code-search indexes on one checkout of the IntelliJ monorepo, compared on what they cost to build and keep, how fast they answer real agent searches, how complete the answers are, and what they can be asked at all.</p>
  <div class="facts"><span>checkout <b>${esc(meta.head?.slice(0, 10))}</b> · ${num(UNIVERSE)} files</span><span><b>${esc(meta.accioVersion)}</b></span><span><b>${esc(meta.fspVersion)}</b></span>${meta.machine ? `<span>${esc(meta.machine.cpu)}, ${meta.machine.cores} cores, ${meta.machine.memGib} GiB</span>` : ''}<span>${esc(meta.startedAt?.slice(0, 10))}</span></div>
  ${loadNote}
</header>

<section>
  <h2>The scorecard</h2>
  <p class="note">Each row puts both tools on one scale. The last column names the better one and by how much.</p>
  ${scorecard()}
  ${hasParts ? partsTable() : ''}
  ${AC.sizes ? sizesTable(AC.sizes) : ''}
  <p class="note">accio’s build covers more: the checkout plus the sources and class files of ${accioLibs.toLocaleString('en-US')} libraries the project uses (about ${num(libFiles)} files more; ${num(accioFiles)} in all against FSP’s ${num(fspFiles)}). FSP indexes the checkout only. A search time for accio includes starting its process (${floor ? fms(floor.p50) : '–'} for a bare <code>accio --version</code>); FSP answers inside a running server.</p>
</section>

<section>
  <h2>How fast each query was answered</h2>
  <p class="note">Every dot is one of the agents’ queries: the median of ${REPS} runs after a warm-up, at the limit the agent asked for. The black tick is the median of the kind. Hover a dot for the query.</p>
  <div class="legend"><span><span class="key k-accio"></span>accio</span><span><span class="key k-fsp"></span>FSP</span></div>
  <div class="tw">${strip()}</div>
  <details><summary>Show the numbers</summary><div class="tw">${speedTable()}</div></details>
</section>

<section>
  <h2>Which queries each answered in full</h2>
  <p class="note">One square per query, graded against every line or file that truly matches. accio missed lines only under OpenSpec’s archive, which it leaves out on purpose. FSP could not run ${failed('fsp').length} queries; the list below says why for each.</p>
  <div class="legend"><span><span class="cell full"></span>every match found</span><span><span class="cell part"></span>some matches missed</span><span><span class="cell fail"></span>could not run</span><span><span class="cell empty"></span>nothing to find</span><span>filled in the tool’s color</span></div>
  <div class="cells-wrap">${cells()}</div>
  <div class="cols">
    <div><h3>accio missed matches</h3><ul class="gaps">${gapList(archiveMiss, 'accio')}</ul><p class="note">accio leaves <code>openspec/changes/archive/</code> out unless the scope names it (decision 2026-11-10-openspec-archive-is-history), yet answers <code>complete</code>. Filed as <a href="https://github.com/JetBrains/accio/issues/1312">accio#1312</a>.</p></div>
    <div><h3>FSP could not run</h3><ul class="gaps">${gapList(failed('fsp'), 'fsp')}</ul><p class="note">Sent as the agent wrote them; nothing was worked around on the client.</p></div>
  </div>
</section>

<section>
  <h2>What agents ask for</h2>
  <p class="note">${num(cov.total)} accio calls by coding agents in ${num(cov.sessions)} sessions in this repository, ${esc(cov.from.slice(0, 10))} to ${esc(cov.to.slice(0, 10))}, from the Claude Code session files. <b>${pc(noRequest / cov.total)}</b> of them ask for uses, subtypes, call paths, tests or change context, which FSP has no request for.</p>
  <div class="legend"><span><span class="key both"></span>both tools have a request</span><span><span class="key k-accio"></span>only accio</span></div>
  <div class="tw">${R.svg}</div>
  <details><summary>Show the numbers</summary><div class="tw">${R.table}</div></details>
  <p class="note">These are calls made to accio, so they show what agents use, not what FSP would be asked for if it were the only tool. FSP’s semantic search ranks by BM25 alone in this release (no embedding model).</p>
</section>

<section>
  <h2>Names declared outside source code</h2>
  <p class="note">Agents here also look up registry keys, plugin extension points and actions, Starlark functions and Bazel targets. accio reads <code>registry.properties</code>, plugin descriptors and BUILD files as the platform and Bazel do. FSP’s declaration index covers source languages, so the agent falls back to a text search and reads every mention.</p>
  <div class="legend"><span><span class="mk mk-first mk-accio"></span>first result</span><span><span class="mk mk-found mk-accio"></span>found, not first</span><span><span class="mk mk-miss"></span>not found</span><span><span class="lbar" style="width:28px"></span>&nbsp;lines of a text search, log scale</span></div>
  ${declMatrix()}
</section>

${freshSection()}
${libsSection()}
${capsSection()}

<details>
  <summary>How it was measured</summary>
  <ul>
    <li><b>Builds.</b> Each phase ran alone on worktrees of the Branch Deck pool at one commit: <code>accio index</code> with an empty <code>ACCIO_HOME</code>; <code>fsp-server</code> over stdio with an empty <code>FSP_DATA_DIR</code>, default settings (watcher, declaration index, BM25 semantic index), timed from <code>initialize</code> to <code>workspace/indexReady</code>. Memory is the resident size of the process tree, sampled every 250 ms. Resident memory is measured idle, after a few queries${B['accio-resident']?.watchers?.length ? `; accio’s per-worktree watchers held ${B['accio-resident'].watchers.map(w => fbytes(w.rssKb * 1024)).join(' and ')}` : ''}.</li>
    <li><b>Queries.</b> The 160 text, regex, file and symbol searches of the November 11 comparison with JetBrains MCP, from Claude Code sessions in this repository. ${REPS} timed runs after a warm-up; a grading run at limit 500.${hasServe ? ' accio ran twice: as the CLI an agent runs (a process per query) and as one <code>accio serve</code> process; both give the same answers (step 15 checks it).' : ''} The truth for text is every line that matches in the files either tool returned or that are named like the query; for files, every tracked or untracked file that matches the glob.</li>
    <li><b>Translation.</b> FSP gets the meaning of the query: the case rule through <code>isCaseSensitive</code>, directory scopes as <code>dirs</code>, other scopes as <code>includes</code>/<code>excludes</code>, a bare glob of accio (<code>Foo*</code>, the file name anywhere) as <code>**/Foo*</code>. A query FSP cannot express in one request is sent as written or counted as not run; nothing is filtered on the client.</li>
    <li><b>FSP partial answers.</b> ${fspPartial.length} queries scoped to directories this checkout does not have: FSP scanned and said <code>partial</code>; the answers are graded like any other.</li>
    <li><b>Not compared.</b> The corpus’s 30 references, semantic and context queries (no FSP request, or BM25 only); answer size (accio prints text for an agent, FSP returns JSON for a client).</li>
    <li><b>Reproduce.</b> <a href="https://github.com/develar/search-bench#fsp--accio">develar/search-bench</a>: <code>bun fsp-bench.mjs --a &lt;worktree&gt; --b &lt;worktree&gt;</code> runs every step, then checks the data and this page’s numbers (step 15).</li>
  </ul>
</details>
</main>
<div id="tip" hidden></div>
<script type="application/json" id="marks">${JSON.stringify(DATA).replace(/</g, '\\u003c')}</script>
<script>
(() => {
  const D = JSON.parse(document.getElementById('marks').textContent)
  const NS = 'http://www.w3.org/2000/svg'
  const el = (name, attrs, parent) => { const e = document.createElementNS(NS, name); for (const k in attrs) e.setAttribute(k, attrs[k]); parent.appendChild(e); return e }
  const tool = t => (t === 'accio' ? 'accio' : 'FSP')
  for (const g of document.querySelectorAll('g.lane-dots')) {
    const y = g.dataset.y, t = g.dataset.t
    for (const [x, qid, label] of D.lanes[g.dataset.lane]) {
      const h = el('g', {class: 'hit', tabindex: '0', 'data-tip': qid + ' · ' + tool(t) + ' · ' + label + ' · ' + D.q[qid]}, g)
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
await Bun.write(numbersFile, JSON.stringify(SCORE.flatMap(g => g.rows.map(r => ({group: g.group, label: r.label, a: r.a, f: r.f}))), null, 1))
console.log(`-> ${opts.out} (${Buffer.byteLength(html)} bytes), ${numbersFile}`)
