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
  const accio = {tool: 'accio', wallMs: 1, exit: 0, homeBytes: 1, peakTreeRssKb: 1}
  const fsp = {tool: 'fsp', initMs: 1, symbolsReadyMs: 2, dataDirBytes: 1, peakTreeRssKb: 1}
  const build = {'accio-cold': accio, 'fsp-cold': fsp}
  expect(checkBuild(build, {required: ['accio-cold', 'fsp-cold']})).toEqual([])
  expect(checkBuild({...build, 'accio-cold': {...accio, exit: 1}}, {required: []})).toEqual(['build accio-cold: accio index exit 1'])
  expect(checkBuild({...build, 'fsp-cold': {...fsp, killed: 'rss'}}, {required: []})).toEqual(['build fsp-cold: killed (rss)'])
  expect(checkBuild(build, {required: ['accio-noop']})).toEqual(['build: no phase accio-noop'])
})

test('build: the parts add up to du, and the libraries are there exactly when the build took them', () => {
  const parts = {'checkout.shard': 60, 'libraries.shard': 30, 'shared.history': 10}
  const accio = {tool: 'accio', wallMs: 1, exit: 0, homeBytes: 100, peakTreeRssKb: 1, parts, checkout: {files: 2, bytes: 20}}
  expect(checkBuild({'accio-cold': accio}, {required: []})).toEqual([])
  expect(checkBuild({'accio-cold': {...accio, homeBytes: 200}}, {required: []})).toEqual(['build accio-cold: the parts sum to 100 bytes, du counted 200'])
  expect(checkBuild({'accio-cold-nolibs': {...accio, env: {ACCIO_NO_LIBS: '1'}}}, {required: []})).toEqual(['build accio-cold-nolibs: 30 bytes of library shards under ACCIO_NO_LIBS'])
  const noLibs = {...accio, homeBytes: 70, parts: {'checkout.shard': 60, 'shared.history': 10}}
  expect(checkBuild({'accio-cold': noLibs}, {required: []})).toEqual(['build accio-cold: no library shard among the parts'])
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
  expect(checkFresh({...ok, runs: [{scenario: 'move', tool: 'accio', legs: [{probes: [{kind: 'file', q: 'a', correctAtMs: null}]}]}]}).length).toBe(1)
})

test('numbers: the page shows what the data says', () => {
  const build = {'accio-cold': {wallMs: 2000, homeBytes: 10}, 'fsp-cold': {folderReadyMs: 4000, dataDirBytes: 5}}
  const runs = [...runsOf('q1', 'accio', 'ok', 2, 30), ...runsOf('q1', 'fsp', 'ok', 2, 10)]
  const grades = [{qid: 'q1', kind: 'text', tools: {accio: {}, fsp: {}}}]
  const numbers = [
    {label: 'Cold build', a: 2, f: 4}, {label: 'Index on disk', a: 10, f: 5}, {label: 'Text', a: 30, f: 10},
    {label: 'Queries it could run', a: 1, f: 1},
  ]
  expect(checkNumbers({numbers, build, runs, grades})).toEqual([])
  numbers[2].a = 60
  expect(checkNumbers({numbers, build, runs, grades})).toEqual(['numbers: Text a shows 60.0 ms, the timed runs say 30.0 ms'])
})

test('numbers: the index of the checkout and its share of the source come from the parts', () => {
  const build = {
    'accio-cold': {wallMs: 2000, homeBytes: 100, parts: {'checkout.shard': 40, 'checkout.dense': 20, 'libraries.shard': 30, 'shared.history': 10}, checkout: {files: 2, bytes: 200}},
    'fsp-cold': {folderReadyMs: 4000, dataDirBytes: 50, parts: {rocks: 45, paths: 5}},
  }
  const runs = [...runsOf('q1', 'accio', 'ok'), ...runsOf('q1', 'fsp', 'ok')]
  const grades = [{qid: 'q1', kind: 'text', tools: {accio: {}, fsp: {}}}]
  const numbers = [
    {label: 'Cold build', a: 2, f: 4}, {label: 'Index on disk', a: 100, f: 50}, {label: 'Queries it could run', a: 1, f: 1},
    {label: 'Index of the checkout', a: 70, f: 50}, {label: 'Less accio’s embeddings', a: 50, f: 50}, {label: 'Share of the source', a: 0.35, f: 0.25},
  ]
  expect(checkNumbers({numbers, build, runs, grades})).toEqual([])
  numbers[3].a = 100
  expect(checkNumbers({numbers, build, runs, grades})).toEqual(['numbers: Index of the checkout a shows 100, the data says 70'])
})
