import {expect, test} from 'bun:test'
import {checkBuild, checkCoverage, checkFresh, checkMeta, checkNumbers, checkRuns, checkServeEqualsCli, checkVersions} from '../lib/checks.mjs'

const corpus = [{qid: 'q1', kind: 'text'}, {qid: 'q2', kind: 'symbol'}, {qid: 'q3', kind: 'references'}]
const runsOf = (qid, tool, outcome, reps = 2, ms = 10) => [
  ...Array.from({length: reps}, (_, i) => ({qid, tool, pass: 'timed', rep: i + 1, ms})),
  {qid, tool, pass: 'grade', outcome, hits: [{file: 'a/B.kt', line: 1}]},
]

test('runs: one grading record per tool and the timed runs, unless the tool could not run the query', () => {
  const runs = [...runsOf('q1', 'accio', 'ok'), ...runsOf('q1', 'fsp', 'ok'), ...runsOf('q2', 'accio', 'ok'), {qid: 'q2', tool: 'fsp', pass: 'grade', outcome: 'unsupported'}]
  expect(checkRuns({corpus, runs, tools: ['accio', 'fsp'], reps: 2})).toEqual([])
  const missing = runs.filter(r => !(r.qid === 'q1' && r.tool === 'fsp' && r.pass === 'grade'))
  expect(checkRuns({corpus, runs: missing, tools: ['accio', 'fsp'], reps: 2})).toEqual(['q1 fsp: 0 grading records, want 1'])
  const short = runs.filter(r => !(r.qid === 'q1' && r.tool === 'accio' && r.rep === 2))
  expect(checkRuns({corpus, runs: short, tools: ['accio', 'fsp'], reps: 2})).toEqual(['q1 accio: 1 timed runs, want 2'])
})

test('meta: a drifted file, a moved HEAD and an unready FSP index fail', () => {
  const ok = {head: 'h', headAtEnd: 'h', drifted: [], dirtyFiles: 0, accioVersion: 'accio 1', tools: ['accio', 'fsp'], fspVersion: 'fsp 1', fspStatus: {folders: [{state: 'ready'}]}}
  expect(checkMeta(ok)).toEqual([])
  expect(checkMeta({...ok, drifted: ['x']}).length).toBe(1)
  expect(checkMeta({...ok, headAtEnd: 'g'}).length).toBe(1)
  expect(checkMeta({...ok, fspStatus: {folders: [{state: 'indexing'}]}}).length).toBe(1)
})

test('serve answers what the CLI answers', () => {
  const runs = [...runsOf('q1', 'accio', 'ok'), ...runsOf('q1', 'accio-serve', 'ok')]
  expect(checkServeEqualsCli(runs)).toEqual([])
  runs.at(-1).hits = [{file: 'a/C.kt', line: 1}]
  expect(checkServeEqualsCli(runs)[0]).toContain('differ')
})

test('build: a killed phase, a failed index and missing phases fail', () => {
  const measured = {warm: {files: 3, ms: 1}, userS: 1, sysS: 1}
  const accio = {tool: 'accio', wallMs: 1, exit: 0, homeBytes: 1, peakTreeRssKb: 1, ...measured}
  const fsp = {tool: 'fsp', initMs: 1, symbolsReadyMs: 2, dataDirBytes: 1, peakTreeRssKb: 1, ...measured, cpuS: 2}
  const build = {'accio-cold': accio, 'fsp-cold': fsp}
  expect(checkBuild(build, {required: ['accio-cold', 'fsp-cold']})).toEqual([])
  expect(checkBuild({...build, 'accio-cold': {...accio, exit: 1}}, {required: []})).toEqual(['build accio-cold: accio index exit 1'])
  expect(checkBuild({...build, 'fsp-cold': {...fsp, killed: 'rss'}}, {required: []})).toEqual(['build fsp-cold: killed (rss)'])
  expect(checkBuild(build, {required: ['accio-noop']})).toEqual(['build: no phase accio-noop'])
  // Both tools are measured alike: a warm checkout, and the CPU from /usr/bin/time.
  expect(checkBuild({...build, 'fsp-cold': {...fsp, warm: undefined}}, {required: []})).toEqual(['build fsp-cold: the checkout was not read before the build'])
  expect(checkBuild({...build, 'fsp-cold': {...fsp, userS: null}}, {required: []})).toEqual(['build fsp-cold: no CPU time from /usr/bin/time'])
})

test('build: the parts add up to du, and the libraries are there exactly when the build took them', () => {
  const parts = {'checkout.shard': 60, 'libraries.shard': 30, 'shared.history': 10}
  const accio = {tool: 'accio', wallMs: 1, exit: 0, homeBytes: 100, peakTreeRssKb: 1, warm: {files: 2, ms: 1}, userS: 1, sysS: 1, parts, checkout: {files: 2, bytes: 20}}
  expect(checkBuild({'accio-cold': accio}, {required: []})).toEqual([])
  expect(checkBuild({'accio-cold': {...accio, homeBytes: 200}}, {required: []})).toEqual(['build accio-cold: the parts sum to 100 bytes, du counted 200'])
  expect(checkBuild({'accio-cold-nolibs': {...accio, env: {ACCIO_NO_LIBS: '1'}}}, {required: []})).toEqual(['build accio-cold-nolibs: 30 bytes of library shards under ACCIO_NO_LIBS'])
  const noLibs = {...accio, homeBytes: 70, parts: {'checkout.shard': 60, 'shared.history': 10}}
  expect(checkBuild({'accio-cold': noLibs}, {required: []})).toEqual([])
  expect(checkBuild({'accio-cold': {...noLibs, stats: 'files 2\nlibraries jdk-openjdk-26.0.2\n'}}, {required: []})).toEqual(['build accio-cold: `stats` lists libraries, but no library shard is among the parts'])
  expect(checkBuild({'accio-cold': {...accio, checkout: null}}, {required: []})).toEqual(['build accio-cold: no size of the checkout'])
})

test('coverage rows sum to the total', () => {
  expect(checkCoverage({total: 3, covered: 2, rows: [{calls: 2}, {calls: 1}]})).toEqual([])
  expect(checkCoverage({total: 4, covered: 2, rows: [{calls: 2}, {calls: 1}]}).length).toBe(1)
})

test('versions agree across the files', () => {
  expect(checkVersions([{file: 'a', accio: 'accio 1'}, {file: 'b', accio: 'accio 1'}])).toEqual([])
  expect(checkVersions([{file: 'a', accio: 'accio 1'}, {file: 'b', accio: 'accio 2'}]).length).toBe(1)
})

test('fresh: the checkout comes back and every probe has a time or a stale mark', () => {
  const ok = {head: 'h', headAtEnd: 'h', dirtyAtEnd: [], runs: [{scenario: 'edit', tool: 'fsp', probes: [{kind: 'text', q: 't', correctAtMs: 5}, {kind: 'symbol', q: 't', correctAtMs: null, stale: true}]}]}
  expect(checkFresh(ok)).toEqual([])
  expect(checkFresh({...ok, dirtyAtEnd: ['M a.kt']}).length).toBe(1)
  expect(checkFresh({...ok, runs: [{scenario: 'move', tool: 'accio', legs: [{checkoutMs: 9, probes: [{kind: 'file', q: 'a', correctAtMs: null}]}]}]}).length).toBe(1)
  // A move's times run from the end of git checkout: the leg carries the checkout's own time.
  const leg = {to: 'r', checkoutMs: 9, probes: [{kind: 'file', q: 'a', correctAtMs: 5}]}
  expect(checkFresh({...ok, runs: [{scenario: 'move', tool: 'fsp', legs: [leg]}]})).toEqual([])
  expect(checkFresh({...ok, runs: [{scenario: 'move', tool: 'fsp', legs: [{...leg, checkoutMs: undefined}]}]})).toEqual(['fresh move fsp: the leg to r has no checkout time'])
})

test('numbers: the page shows what the data says', () => {
  const build = {'accio-cold': {wallMs: 2000, homeBytes: 10}, 'fsp-cold': {folderReadyMs: 4000, dataDirBytes: 5}}
  const runs = [...runsOf('q1', 'accio', 'ok', 2, 30), ...runsOf('q1', 'fsp', 'ok', 2, 10)]
  const grades = [{qid: 'q1', kind: 'text', tools: {accio: {}, fsp: {}}}]
  const numbers = [
    {label: 'Cold build', a: 2, f: 4}, {label: 'Whole index on disk', a: 10, f: 5}, {label: 'Text', a: 30, f: 10},
    {label: 'Queries it could run', a: 1, f: 1},
  ]
  expect(checkNumbers({numbers, build, runs, grades})).toEqual([])
  numbers[2].a = 60
  expect(checkNumbers({numbers, build, runs, grades})).toEqual(['numbers: Text a shows 60.0 ms, the timed runs say 30.0 ms'])
})

test('numbers: the same job and its share of the source come from the parts and the meter', () => {
  const build = {
    'accio-cold': {wallMs: 2000, homeBytes: 100, checkout: {files: 2, bytes: 200},
      parts: {'checkout.shard': 40, 'checkout.dense': 20, 'libraries.shard': 30, 'shared.history': 10},
      sizes: [{tier: 'project', kind: 'shard', archives: 1, payload: 40, other: 0, tables: [{name: 'tok_postings', bytes: 30}, {name: 'occurrences.bytes', bytes: 10}]}]},
    'fsp-cold': {folderReadyMs: 4000, dataDirBytes: 50, parts: {rocks: 45, paths: 5}},
  }
  const runs = [...runsOf('q1', 'accio', 'ok'), ...runsOf('q1', 'fsp', 'ok')]
  const grades = [{qid: 'q1', kind: 'text', tools: {accio: {}, fsp: {}}}]
  const numbers = [
    {label: 'Cold build', a: 2, f: 4}, {label: 'Whole index on disk', a: 100, f: 50}, {label: 'Queries it could run', a: 1, f: 1},
    {label: 'Same job on disk', a: 30, f: 50}, {label: 'Share of the source', a: 0.15, f: 0.25},
  ]
  expect(checkNumbers({numbers, build, runs, grades})).toEqual([])
  numbers[3].a = 40
  expect(checkNumbers({numbers, build, runs, grades})).toEqual(['numbers: Same job on disk a shows 40, the data says 30'])
})

test('build: accio’s own meter fits the files of its tier', () => {
  const parts = {'checkout.shard': 100_000, 'checkout.dense': 50_000, 'libraries.shard': 30_000}
  const sizes = [
    {tier: 'project', kind: 'shard', archives: 2, payload: 95_000, other: 1000, tables: [{name: 'symbols', bytes: 94_000}]},
    {tier: 'project', kind: 'dense', archives: 2, payload: 49_000, other: 0, tables: [{name: 'vectors', bytes: 49_000}]},
    {tier: 'library', kind: 'shard', archives: 1, payload: 29_000, other: 0, tables: [{name: 'symbols', bytes: 29_000}]},
  ]
  const accio = {tool: 'accio', wallMs: 1, exit: 0, homeBytes: 180_000, peakTreeRssKb: 1, warm: {files: 1, ms: 1}, userS: 1, sysS: 1, parts, sizes, checkout: {files: 1, bytes: 1}}
  expect(checkBuild({'accio-cold': accio}, {required: []})).toEqual([])
  // A library shard counted as the checkout's: the project payload no longer fits its files.
  const swapped = {...accio, parts: {'checkout.shard': 70_000, 'checkout.dense': 50_000, 'libraries.shard': 60_000}}
  expect(checkBuild({'accio-cold': swapped}, {required: []})).toEqual([
    'build accio-cold: accio counts 95000 bytes of project shard in 2 archives, the files hold 70000',
    'build accio-cold: accio counts 29000 bytes of library shard in 1 archives, the files hold 60000',
  ])
  const unmetered = {...accio, homeBytes: 180_000 + 2 ** 21, parts: {...parts, 'checkout.bm25': 2 ** 21}}
  expect(checkBuild({'accio-cold': unmetered}, {required: []})).toEqual([`build accio-cold: ${2 ** 21} bytes of project bm25 files that accio does not count`])
})
