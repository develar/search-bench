#!/usr/bin/env bun
// Step 4: runs the corpus live on both tools, on the same checkout.
// Output: data/runs.jsonl (appended per query), data/run-meta.json, data/snapshot/.
//
// Usage: bun 4-run.mjs [--max 5] [--kinds text,regex] [--resume] [--reps 3] [--qid q001,q002] [--tools accio,accio-serve,fsp,accio-fsp
//          --fsp <fsp-server> --fsp-data <dir> --accio-fsp-home <ACCIO_HOME of accio fsp>]
// `accio` is the CLI as an agent runs it (a process per query); `accio-serve` the same queries to one `accio serve`
// process, the server form that answers like FSP inside a running process; `fsp` and `accio-fsp` the same FSP requests
// to `fsp-server` and to `accio fsp` (lib/arms.mjs).
import {mkdirSync, existsSync, readFileSync, appendFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {cpus, loadavg, totalmem} from 'node:os'
import {readJsonl} from './lib/jsonl.mjs'
import {McpStdio} from './lib/mcp-stdio.mjs'
import {REPO, gitHead, loadUniverse, readRepoFile} from './lib/universe.mjs'
import {fileNameCandidates} from './lib/candidates.mjs'
import {accioRefreshNote, parseAccioHeaders} from './lib/accio-cmd.mjs'
import {LspStdio} from './lib/lsp-stdio.mjs'
import {fspRequest, fspOutcome} from './lib/fsp.mjs'
import {AccioServe, serveRequest} from './lib/accio-serve.mjs'
import {FSP_ARMS, armVersion, fspLauncher, isFspArm} from './lib/arms.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    corpus: {type: 'string', default: join(HERE, 'data/corpus.jsonl')},
    out: {type: 'string', default: join(HERE, 'data/runs.jsonl')},
    max: {type: 'string'},
    kinds: {type: 'string'},
    qid: {type: 'string'},
    resume: {type: 'boolean', default: false},
    reps: {type: 'string', default: '3'},
    timeout: {type: 'string', default: '60000'},
    'grade-limit': {type: 'string', default: '500'},
    accio: {type: 'string', default: 'accio'},
    proxy: {type: 'string', default: join(REPO, 'community/build/mcp-servers/ij-proxy/dist/ij-mcp-proxy.mjs')},
    tools: {type: 'string', default: 'ijproxy,accio'},
    fsp: {type: 'string'},
    'fsp-data': {type: 'string'},
    'accio-fsp-home': {type: 'string'},
    meta: {type: 'string', default: join(HERE, 'data/run-meta.json')},
    snapshot: {type: 'string', default: join(HERE, 'data/snapshot')},
  },
})
const REPS = Number(opts.reps)
const TIMEOUT = Number(opts.timeout)
const GRADE_LIMIT = Number(opts['grade-limit'])
const SNAP = opts.snapshot
const TOOLS = opts.tools.split(',')
const has = t => TOOLS.includes(t)
mkdirSync(SNAP, {recursive: true})

let corpus = await readJsonl(opts.corpus)
if (opts.kinds) {
  const k = new Set(opts.kinds.split(','))
  corpus = corpus.filter(e => k.has(e.kind))
}
if (opts.qid) {
  const q = new Set(opts.qid.split(','))
  corpus = corpus.filter(e => q.has(e.qid))
}
const done = new Set()
if (opts.resume && existsSync(opts.out)) {
  for (const r of await readJsonl(opts.out)) if (r.pass === 'done') done.add(r.qid)
}
corpus = corpus.filter(e => !done.has(e.qid))
if (opts.max) corpus = corpus.slice(0, Number(opts.max))

// --- snapshot of the files the oracle reads
const snapIndexFile = join(SNAP, 'index.json')
const snapIndex = existsSync(snapIndexFile) ? JSON.parse(readFileSync(snapIndexFile, 'utf8')) : {}
function snapshot(file) {
  if (snapIndex[file] !== undefined) return
  const text = readRepoFile(file)
  if (text == null || text.length > 4 * 1024 * 1024) {
    snapIndex[file] = null
    return
  }
  const hash = Bun.hash(text).toString(16)
  snapIndex[file] = hash
  const path = join(SNAP, hash + '.txt')
  if (!existsSync(path)) Bun.write(path, text)
}

// --- the tools
function ijArgs(e, limit) {
  const a = {...e.ijproxy.args}
  delete a.projectPath
  delete a.project_path
  a.limit = limit
  return a
}

function ijOutcome(r) {
  if (r.timeoutClient) return {outcome: 'timeout', hits: [], complete: false, error: 'client timeout'}
  let data = r.structured
  if (!data) {
    try {
      data = JSON.parse(r.text)
    }
    catch {
      data = null
    }
  }
  if (r.isError || !data || typeof data !== 'object') {
    const unsupported = /PatternSyntax|regex|Unclosed|Illegal|dangling/i.test(r.text)
    return {outcome: unsupported ? 'unsupported' : 'error', hits: [], complete: null, error: r.text.slice(0, 400)}
  }
  const items = data.items ?? []
  const hits = items.map(i => ({file: i.filePath, line: i.startLine ?? null, endLine: i.endLine ?? null, name: i.name ?? undefined}))
  const timeout = data.partialResultReason && /timed out/i.test(data.partialResultReason)
  return {outcome: timeout ? 'timeout' : data.more ? 'cut' : 'ok', hits, complete: !data.more, reason: data.partialResultReason}
}

async function runIj(mcp, e, limit) {
  const t0 = performance.now()
  try {
    const r = await mcp.call(e.ijproxy.tool, ijArgs(e, limit), TIMEOUT)
    return {ms: r.ms, bytes: Buffer.byteLength(r.text), ...ijOutcome(r)}
  }
  catch (err) {
    if (err.timeout) return {ms: performance.now() - t0, bytes: 0, ...ijOutcome({timeoutClient: true})}
    throw err
  }
}

function accioArgv(e, {limit, json}) {
  const argv = [...e.accio]
  const li = argv.indexOf('--limit')
  if (li >= 0) argv.splice(li, 2)
  argv.push('--limit', String(limit))
  if (json) argv.push('--format', 'json')
  return argv
}

function accioJsonHits(e, data) {
  const obj = Array.isArray(data) ? data[0] : data
  if (!obj) return {hits: [], complete: null}
  const raw = obj.hits ?? []
  const hits = raw.map(h => (typeof h === 'string'
    ? {file: h, line: null}
    : {file: h.file, line: h.line ?? null, endLine: h.end_line ?? h.in?.end ?? null, name: h.name, kind: h.kind, resolved: h.resolved}))
  return {hits, complete: obj.complete ?? null, quality: obj.quality ?? null, note: obj.note ?? null}
}

async function runAccio(e, {limit, json}) {
  const argv = accioArgv(e, {limit, json})
  const t0 = performance.now()
  const p = Bun.spawn([opts.accio, ...argv], {cwd: REPO, stdout: 'pipe', stderr: 'pipe', env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}})
  const timer = setTimeout(() => p.kill(), TIMEOUT)
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const code = await p.exited
  clearTimeout(timer)
  const ms = performance.now() - t0
  const text = stdout + (stderr ? '\n' + stderr : '')
  const refresh = accioRefreshNote(text)
  const base = {ms, bytes: Buffer.byteLength(stdout), refresh, exit: code}
  if (p.signalCode || ms >= TIMEOUT) return {...base, outcome: 'timeout', hits: [], complete: false, error: 'client timeout'}
  if (code !== 0 && !stdout.trim()) {
    const unsupported = /regex parse error|look-around|backreference|unrecognized escape|repetition operator/i.test(text)
    return {...base, outcome: unsupported ? 'unsupported' : 'error', hits: [], complete: null, error: text.slice(0, 400)}
  }
  if (json) {
    let data
    try {
      data = JSON.parse(stdout)
    }
    catch {
      return {...base, outcome: 'error', hits: [], complete: null, error: 'bad json: ' + stdout.slice(0, 200)}
    }
    const r = accioJsonHits(e, data)
    return {...base, ...r, outcome: r.complete === false ? 'cut' : 'ok'}
  }
  const [h] = parseAccioHeaders(text)
  return {...base, outcome: h ? (h.complete === false ? 'cut' : 'ok') : 'unparsed', complete: h?.complete ?? null, quality: h?.quality ?? null, count: h?.count ?? null, hits: undefined}
}

async function runFsp(srv, e, limit) {
  const req = fspRequest(e, REPO, limit)
  if (req.unsupported) return {ms: 0, bytes: 0, outcome: 'unsupported', hits: [], complete: null, error: req.unsupported}
  const t0 = performance.now()
  let r
  try {
    r = await srv.request(req.method, req.params, TIMEOUT)
  }
  catch (err) {
    if (err.timeout) return {ms: performance.now() - t0, bytes: 0, ...fspOutcome(req, {timeout: true}, [REPO])}
    throw err
  }
  const bytes = Buffer.byteLength(JSON.stringify(r.result ?? r.error ?? null))
  return {ms: r.ms, bytes, ...fspOutcome(req, r, [REPO]), request: {method: req.method, params: req.params}}
}
const toolForm = (tool, e) => (isFspArm(tool) ? !fspRequest(e, REPO, e.limit).unsupported : tool === 'accio-serve' ? !!e.accio && !serveRequest(e.accio).unsupported : !!e[tool])

async function runServe(srv, e, limit) {
  const req = serveRequest(accioArgv(e, {limit, json: false}))
  if (req.unsupported) return {ms: 0, bytes: 0, outcome: 'unsupported', hits: [], complete: null, error: req.unsupported}
  let r
  try {
    r = await srv.request(req.method, req.params, TIMEOUT)
  }
  catch (err) {
    if (err.timeout) return {ms: TIMEOUT, bytes: 0, outcome: 'timeout', hits: [], complete: false, error: 'client timeout'}
    throw err
  }
  const base = {ms: r.ms, bytes: r.bytes, request: req}
  if (r.error) {
    const unsupported = /regex parse error|look-around|backreference|unrecognized escape|repetition operator/i.test(r.error.message ?? '')
    return {...base, outcome: unsupported ? 'unsupported' : 'error', hits: [], complete: null, error: `${r.error.code}: ${r.error.message}`.slice(0, 400)}
  }
  const h = accioJsonHits(e, r.result?.answer)
  return {...base, ...h, notes: r.result?.notes?.length ? r.result.notes : undefined, outcome: h.complete === false ? 'cut' : 'ok'}
}

// --- preflight
const meta = {startedAt: new Date().toISOString(), repo: REPO, head: await gitHead()}
meta.dirtyFiles = (await spawnText(['git', '-C', REPO, 'status', '--porcelain', '--untracked-files=no'], 60000)).split('\n').filter(Boolean).length
// `accio stats` can wait for an index build; give it 20 s.
async function spawnText(cmd, ms) {
  const p = Bun.spawn(cmd, {cwd: REPO, stdout: 'pipe', stderr: 'pipe'})
  const timer = setTimeout(() => p.kill(), ms)
  const out = await new Response(p.stdout).text()
  await p.exited
  clearTimeout(timer)
  return p.signalCode ? `killed after ${ms} ms` : out
}
meta.accioStats = (await spawnText([opts.accio, 'stats', '--no-build'], 20000)).slice(0, 4000)
meta.loadAvgStart = loadavg()
meta.accioVersion = Bun.spawnSync([opts.accio, '--version']).stdout.toString().trim()
meta.tools = TOOLS
meta.machine = {cpu: cpus()[0]?.model, cores: cpus().length, memGib: Math.round(totalmem() / 2 ** 30)}
let mcp = null
const fspSrv = {}
let serve = null
if (has('ijproxy')) {
  mcp = new McpStdio({command: ['bun', opts.proxy], cwd: REPO})
  const init = await mcp.initialize()
  meta.proxy = init.serverInfo
  meta.proxyInstructions = init.instructions
  const ps = await mcp.call('get_project_status', {}, 30000)
  meta.projectStatus = ps.text
  const psData = JSON.parse(ps.text || '{}')
  if (psData.isDumb || psData.scanningInProgress || psData.ready === false) {
    console.error('the IDE indexes or scans now:', ps.text)
    process.exit(2)
  }
  const probe = await mcp.call('search_file', {q: 'AGENTS.md', limit: 1}, 30000)
  if (probe.isError) {
    console.error('the IDE does not answer for this project:', probe.text.slice(0, 300))
    process.exit(2)
  }
}
for (const arm of FSP_ARMS.filter(has)) {
  const l = fspLauncher(arm, opts)
  const srv = (fspSrv[arm] = new LspStdio({command: l.command, cwd: REPO, env: l.env}))
  const t0 = performance.now()
  const init = await srv.initialize({searchFolders: [{uri: 'file://' + REPO, name: 'repo'}]})
  // `fsp` keeps the fields of the two-arm runs; another FSP arm has a record of its own under `fspArms`.
  const m = arm === 'fsp' ? meta : ((meta.fspArms ??= {})[arm] = {})
  const at = arm === 'fsp' ? k => 'fsp' + k : k => k[0].toLowerCase() + k.slice(1)
  m[at('Server')] = init.serverInfo
  m[at('Version')] = armVersion(arm, opts)
  m[at('Capabilities')] = init.capabilities
  // Wait for the hot start of the persisted store: the timed runs measure the served index, not a scan.
  let st
  for (;;) {
    st = (await srv.request('workspace/indexStatus', null, 60000)).result
    const f = st?.folders?.[0]
    if (f?.state === 'ready' && (!f.symbolIndex || f.symbolIndex.state === 'ready')) break
    if (f?.error || performance.now() - t0 > (arm === 'fsp' ? 15 : 60) * 60_000) {
      console.error(`the ${arm} index is not ready:`, JSON.stringify(st))
      process.exit(2)
    }
    await Bun.sleep(500)
  }
  m[at('Status')] = st
  m[at('ReadyMs')] = performance.now() - t0
}
if (has('accio-serve')) {
  serve = new AccioServe({accio: opts.accio, cwd: REPO})
  const t0 = performance.now()
  // The run writes no file, so it reports its writes (none): the query skips the strict wait, as FSP without `highWaterMark`.
  meta.serveInit = await serve.init({reportsWrites: true})
  meta.serveReportsWrites = true
  // A root without an index builds it at `init`; a query answers `indexing` until it is ready.
  for (;;) {
    const r = await serve.request('files', {patterns: ['README.md'], limit: '1'}, 120_000)
    if (!r.error) break
    if (r.error.code !== 'indexing' || performance.now() - t0 > 30 * 60_000) {
      console.error('accio serve does not answer:', JSON.stringify(r.error), serve.stderr.slice(-400))
      process.exit(2)
    }
    await Bun.sleep(1000)
  }
  meta.serveReadyMs = performance.now() - t0
}
await Bun.write(opts.meta, JSON.stringify(meta, null, 2))
console.log(`HEAD ${meta.head.slice(0, 10)}, dirty ${meta.dirtyFiles}, ${meta.accioVersion}, ${meta.proxyInstructions ?? ''} ${meta.fspVersion ?? ''} ${Object.values(meta.fspArms ?? {}).map(a => a.version).join(' ')}`)
console.log(`queries ${corpus.length}, reps ${REPS}`)

const universe = await loadUniverse()
const write = rec => appendFileSync(opts.out, JSON.stringify(rec) + '\n')

let qi = 0
for (const e of corpus) {
  qi++
  const tStart = performance.now()
  const summary = {}
  // Timed passes at the limit the agent asked for: one warm-up, then REPS.
  for (let rep = 0; rep <= REPS; rep++) {
    const order = (rep + qi) % 2 === 0 ? TOOLS : [...TOOLS].reverse()
    for (const tool of order) {
      if (!toolForm(tool, e)) continue
      const r = tool === 'ijproxy' ? await runIj(mcp, e, e.limit) : isFspArm(tool) ? await runFsp(fspSrv[tool], e, e.limit) : tool === 'accio-serve' ? await runServe(serve, e, e.limit) : await runAccio(e, {limit: e.limit, json: false})
      const pass = rep === 0 ? 'warmup' : 'timed'
      const keepHits = tool !== 'accio' && rep === 1
      write({qid: e.qid, tool, pass, rep, ...r, hits: keepHits ? r.hits : undefined, nHits: r.hits?.length ?? r.count ?? null})
      if (pass === 'timed') (summary[tool] ??= []).push(r.ms)
      if (keepHits) write({qid: e.qid, tool, pass: 'asked', ...r})
    }
  }
  // The "as asked" hits of accio: one untimed JSON run at the original limit.
  if (has('accio') && e.accio) write({qid: e.qid, tool: 'accio', pass: 'asked', ...(await runAccio(e, {limit: e.limit, json: true}))})
  // The grading pass: limit 500, untimed.
  const grade = {}
  if (has('ijproxy') && e.ijproxy) write({qid: e.qid, tool: 'ijproxy', pass: 'grade', ...(grade.ijproxy = await runIj(mcp, e, GRADE_LIMIT))})
  // A query FSP has no request for is still recorded: an `unsupported` answer, graded as a miss.
  for (const arm of FSP_ARMS.filter(has)) if (['text', 'regex', 'file', 'symbol'].includes(e.kind)) write({qid: e.qid, tool: arm, pass: 'grade', ...(grade[arm] = await runFsp(fspSrv[arm], e, GRADE_LIMIT))})
  if (has('accio') && e.accio) write({qid: e.qid, tool: 'accio', pass: 'grade', ...(grade.accio = await runAccio(e, {limit: GRADE_LIMIT, json: true}))})
  if (has('accio-serve') && toolForm('accio-serve', e)) write({qid: e.qid, tool: 'accio-serve', pass: 'grade', ...(grade['accio-serve'] = await runServe(serve, e, GRADE_LIMIT))})
  // Snapshot the files the grader reads.
  if (e.kind !== 'file') {
    const files = new Set(fileNameCandidates(e, universe))
    for (const g of Object.values(grade)) for (const h of g.hits ?? []) if (h.file) files.add(h.file)
    for (const f of files) snapshot(f)
  }
  write({qid: e.qid, pass: 'done', ms: performance.now() - tStart, load: loadavg()[0]})
  const med = v => (v ? v.sort((a, b) => a - b)[Math.floor(v.length / 2)].toFixed(0) : '–')
  console.log(`${e.qid} load ${loadavg()[0].toFixed(0).padStart(3)} ${e.kind.padEnd(10)} ${e.origin.padEnd(7)} ${TOOLS.map(t => `${t} ${med(summary[t]).padStart(6)} ms ${String(grade[t]?.outcome ?? '–').padEnd(11)} ${String(grade[t]?.hits?.length ?? '').padStart(3)}`).join(' ')} ${JSON.stringify(e.q).slice(0, 60)}`)
  if (qi % 10 === 0) await Bun.write(snapIndexFile, JSON.stringify(snapIndex))
}
await Bun.write(snapIndexFile, JSON.stringify(snapIndex))

// Drift: hash the snapshot files again.
const drifted = []
for (const [file, hash] of Object.entries(snapIndex)) {
  if (!hash) continue
  const now = readRepoFile(file)
  if (now == null || Bun.hash(now).toString(16) !== hash) drifted.push(file)
}
meta.finishedAt = new Date().toISOString()
meta.headAtEnd = await gitHead()
meta.drifted = drifted
await Bun.write(opts.meta, JSON.stringify(meta, null, 2))
console.log(`done; drifted files ${drifted.length}; HEAD at end ${meta.headAtEnd.slice(0, 10)}`)
mcp?.close()
for (const srv of Object.values(fspSrv)) await srv.shutdown()
await serve?.close()
