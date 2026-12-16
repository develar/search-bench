#!/usr/bin/env bun
// Step 12: how fast each tool sees a change on the disk. A scenario makes one change and measures, per tool, the time
// from the write to the first correct answer of each probe (a text, a file name, a declaration), polling until it
// is right or `--wait-ms` runs out. Each tool gets a change of its own (a fresh token), one tool after another.
//
// Scenarios:
// - `edit`: a function with a new name appended to a tracked Kotlin file;
// - `add`: a new Kotlin file declaring a new class;
// - `delete`: a tracked Kotlin file removed (its class and name must disappear);
// - `move`: the checkout moved to `--move <rev>` and back, one tool running at a time: the file only at HEAD
//   must disappear and the file only at <rev> appear. The time runs from the moment `git checkout` returns, when an
//   agent would ask next; the checkout's own time is `checkoutMs`. A tool may take in the change while git writes it,
//   which counts for it, as it does for the agent.
//
// Tools: `fsp` (polled), `fsp-mark` (the first text and file request carries `highWaterMark`, §6.8), `accio` (the
// CLI: freshness at query time), `accio-serve` (`accio serve`, no notice), `accio-serve-changed` (`changed` with the
// path first, as an IDE that saved the file), `accio-fsp` and `accio-fsp-mark` (`accio fsp`, as `fsp` and `fsp-mark`).
//
// Usage: BENCH_REPO=<worktree> ACCIO_HOME=<home> bun 12-fresh.mjs --fsp <fsp-server> --fsp-data <dir> [--accio-fsp-home <dir>]
//          [--scenarios edit,add,delete,move] [--tools fsp,fsp-mark,accio,accio-serve,accio-serve-changed,accio-fsp,accio-fsp-mark]
//          [--move HEAD~10000] [--wait-ms 30000] [--out data/fresh-fsp.json]
// The checkout must be clean; the step restores every file it touched and the HEAD it found, and checks both.
import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {parseArgs} from 'node:util'
import {loadavg} from 'node:os'
import {LspStdio} from './lib/lsp-stdio.mjs'
import {AccioServe} from './lib/accio-serve.mjs'
import {FSP_ARMS, armVersion, fspLauncher, isFspArm} from './lib/arms.mjs'
import {REPO} from './lib/universe.mjs'
import {duBytes, fspReady, gitHeadOf, gitStatus, sampleTree, sampleTreeAndExe} from './lib/proc.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    fsp: {type: 'string'},
    'fsp-data': {type: 'string'},
    'accio-fsp-home': {type: 'string'},
    accio: {type: 'string', default: 'accio'},
    scenarios: {type: 'string', default: 'edit,add,delete,move'},
    tools: {type: 'string', default: 'fsp,fsp-mark,accio,accio-serve,accio-serve-changed'},
    move: {type: 'string', default: 'HEAD~10000'},
    'wait-ms': {type: 'string', default: '30000'},
    'move-wait-ms': {type: 'string', default: '3600000'},
    out: {type: 'string', default: join(HERE, 'data/fresh-fsp.json')},
  },
})
if (!opts.fsp || !opts['fsp-data']) throw new Error('--fsp <fsp-server> and --fsp-data <dir> are required')
const SCENARIOS = opts.scenarios.split(',')
const TOOLS = opts.tools.split(',')
const WAIT = Number(opts['wait-ms'])
const ENV = {...process.env, GIT_OPTIONAL_LOCKS: '0'}
delete ENV.ACCIO_IDE
const git = (...a) => Bun.spawnSync(['git', '-C', REPO, ...a], {env: ENV})
const gitOut = (...a) => git(...a).stdout.toString()
const uri = p => 'file://' + join(REPO, p)
const rel = u => decodeURIComponent(u.replace(/^file:\/\//, '')).slice(REPO.length + 1)

const head0 = gitHeadOf(REPO)
// The branch the checkout is on, if any: the move comes back to it, not to a detached HEAD.
const branch0 = gitOut('symbolic-ref', '-q', '--short', 'HEAD').trim() || null
const backTo = () => (branch0 ? ['checkout', '--quiet', branch0] : ['checkout', '--detach', '--quiet', head0])
if (gitStatus(REPO).length) throw new Error(`${REPO} is not clean: the step needs a clean checkout`)

// --- the probes: each answers the set of files that hold a text, a file name or a declaration
const fileOf = h => (typeof h === 'string' ? h : h.file)
function accioFiles(data) {
  const obj = Array.isArray(data) ? data[0] : data
  return {files: new Set((obj?.hits ?? []).map(fileOf)), labels: [obj?.quality, obj?.complete === false ? 'cut' : null, obj?.note ? 'note' : null].filter(Boolean)}
}
const CLI_ARGV = {
  text: q => ['locate', q, '--limit', '50'],
  file: q => ['files', q, '--limit', '20'],
  symbol: q => ['symbol', q, '--limit', '20'],
}
const SERVE = {
  text: q => ['locate', {queries: [q], limit: '50'}],
  file: q => ['files', {patterns: [q], limit: '20'}],
  symbol: q => ['symbol', {names: [q], limit: '20'}],
}
const FSP = {
  text: (q, mark) => ['workspace/textSearch', {query: q, isRegExp: false, isCaseSensitive: true, maxResults: 50, ...(mark ? {highWaterMark: mark, highWaterMarkWaitMs: WAIT} : {})}],
  file: (q, mark) => ['workspace/fileSearch', {query: '', includes: [q], maxResults: 20, ...(mark ? {highWaterMark: mark, highWaterMarkWaitMs: WAIT} : {})}],
  symbol: q => ['workspace/symbolSearch', {query: q, matchMode: 'exact', isCaseSensitive: true, maxResults: 20}],
}

const ctx = {fsp: {}, serve: null}
// The FSP arm of a tool: `fsp-mark` asks `fsp`, `accio-fsp-mark` asks `accio-fsp`.
const armOf = tool => tool.replace(/-mark$/, '')
const isMark = tool => tool.endsWith('-mark') && isFspArm(armOf(tool))
async function ask(tool, kind, q, {mark} = {}) {
  if (tool === 'accio') {
    const p = Bun.spawn([opts.accio, ...CLI_ARGV[kind](q), '--format', 'json'], {cwd: REPO, env: ENV, stdout: 'pipe', stderr: 'pipe'})
    const out = await new Response(p.stdout).text()
    await p.exited
    try {
      return accioFiles(JSON.parse(out))
    }
    catch {
      return {files: new Set(), labels: ['error'], error: out.slice(0, 300)}
    }
  }
  if (tool.startsWith('accio-serve')) {
    const [m, params] = SERVE[kind](q)
    const r = await ctx.serve.request(m, params, 600_000)
    if (r.error) return {files: new Set(), labels: ['error'], error: `${r.error.code}: ${r.error.message}`}
    return accioFiles(r.result.answer)
  }
  const [m, params] = FSP[kind](q, mark)
  const r = await ctx.fsp[tool].request(m, params, 600_000)
  if (r.error) return {files: new Set(), labels: ['error'], error: `${r.error.code} ${r.error.message}`}
  const res = r.result ?? {}
  return {files: new Set((res.results ?? []).map(x => rel(x.uri))), labels: [res.completeness, res.limitHit ? 'cut' : null, res.note ? 'note' : null].filter(Boolean), note: res.note}
}

// Polls one probe until `expect` holds: {kind, q, present?: path, absent?: path}.
async function probe(tool, p, t0, waitMs, markAt) {
  let attempts = 0
  let first = null
  for (;;) {
    const mark = attempts === 0 && isMark(tool) && p.kind !== 'symbol' ? markAt : undefined
    const a = await ask(armOf(tool), p.kind, p.q, {mark})
    attempts++
    const ok = p.present ? a.files.has(p.present) : !a.files.has(p.absent)
    const at = performance.now() - t0
    first ??= {ok, atMs: at, labels: a.labels, error: a.error, note: a.note}
    if (ok) return {...p, attempts, first, correctAtMs: at, labels: a.labels}
    if (at > waitMs) return {...p, attempts, first, correctAtMs: null, labels: a.labels, stale: true, error: a.error}
    await Bun.sleep(tool === 'accio' ? 0 : 20)
  }
}

// --- tracked files the scenarios use: Kotlin files that declare a class of their own name
function kotlinTargets() {
  const files = gitOut('ls-files', '--', '*.kt').split('\n').filter(Boolean).sort()
  const out = []
  // A fixed stride through the sorted list: the same files on the same commit.
  for (let i = 0; i < files.length && out.length < 2; i += Math.max(1, Math.floor(files.length / 97))) {
    const f = files[i]
    const name = basename(f, '.kt')
    const text = readFileSync(join(REPO, f), 'utf8')
    if (new RegExp(`^(?:\\w+ )*class ${name}\\b`, 'm').test(text) && text.length < 200_000) out.push({file: f, name, text})
  }
  if (out.length < 2) throw new Error('no two Kotlin files that declare a class of their own name')
  return out
}

// `which`: the tools to serve.
async function startServers(which) {
  for (const arm of FSP_ARMS.filter(a => which.some(t => armOf(t) === a))) {
    if (ctx.fsp[arm]) continue
    const l = fspLauncher(arm, opts)
    ctx.fsp[arm] = new LspStdio({command: l.command, cwd: REPO, env: l.env})
    await ctx.fsp[arm].initialize({searchFolders: [{uri: 'file://' + REPO, name: 'repo'}]})
    await fspReady(ctx.fsp[arm])
  }
  if (which.some(t => t.startsWith('accio-serve')) && !ctx.serve) {
    ctx.serve = new AccioServe({accio: opts.accio, cwd: REPO})
    await ctx.serve.init()
    for (;;) {
      const r = await ctx.serve.request('files', {patterns: ['README.md'], limit: '1'}, 600_000)
      if (!r.error) break
      if (r.error.code !== 'indexing') throw new Error(`accio serve: ${JSON.stringify(r.error)}`)
      await Bun.sleep(1000)
    }
  }
}
async function stopServers() {
  for (const srv of Object.values(ctx.fsp)) await srv.shutdown()
  await ctx.serve?.close()
  ctx.fsp = {}
  ctx.serve = null
}

const result = {
  startedAt: new Date().toISOString(), repo: REPO, head: head0, waitMs: WAIT, moveWaitMs: Number(opts['move-wait-ms']), load: [loadavg()[0]],
  accioVersion: Bun.spawnSync([opts.accio, '--version']).stdout.toString().trim(),
  fspVersion: Bun.spawnSync([opts.fsp, '--version']).stdout.toString().trim(), runs: [],
}
if (TOOLS.some(t => armOf(t) === 'accio-fsp')) result.accioFspVersion = armVersion('accio-fsp', opts)
const save = () => writeFileSync(opts.out, JSON.stringify(result, null, 1))
const touched = new Set()

// Restores every file a scenario touched to HEAD and removes the files it added.
function restore() {
  for (const f of touched) {
    const tracked = git('ls-files', '--error-unmatch', '--', f).exitCode === 0
    if (tracked) git('checkout', '--', f)
    else if (existsSync(join(REPO, f))) unlinkSync(join(REPO, f))
  }
  touched.clear()
}

const fileTools = TOOLS
const [editT, delT] = kotlinTargets()
const tokenOf = (scenario, tool) => `Fspfresh${scenario[0].toUpperCase()}${tool.replace(/\W/g, '')}${Date.now().toString(36)}`

try {
  if (SCENARIOS.some(s => s !== 'move')) await startServers(fileTools)
  for (const scenario of SCENARIOS.filter(s => s !== 'move')) {
    for (const tool of fileTools) {
      const tok = tokenOf(scenario, tool)
      let probes
      let paths
      if (scenario === 'edit') {
        paths = [editT.file]
        probes = [{kind: 'text', q: tok, present: editT.file}, {kind: 'symbol', q: tok, present: editT.file}]
      }
      else if (scenario === 'add') {
        const f = join(dirname(editT.file), `${tok}.kt`)
        paths = [f]
        probes = [{kind: 'text', q: tok, present: f}, {kind: 'file', q: `**/${tok}.kt`, present: f}, {kind: 'symbol', q: tok, present: f}]
      }
      else if (scenario === 'delete') {
        paths = [delT.file]
        probes = [{kind: 'file', q: `**/${delT.name}.kt`, absent: delT.file}, {kind: 'symbol', q: delT.name, absent: delT.file}]
        // The tool must see the file before the deletion, or the scenario proves nothing.
        for (const p of probes) {
          const a = await ask(armOf(tool), p.kind, p.q)
          if (!a.files.has(delT.file)) throw new Error(`${tool} does not see ${delT.file} before the deletion (${p.kind})`)
        }
      }
      else throw new Error(`unknown scenario ${scenario}`)
      for (const p of paths) touched.add(p)
      const markAt = Date.now()
      const t0 = performance.now()
      if (scenario === 'edit') writeFileSync(join(REPO, editT.file), editT.text + `\nfun ${tok}() = Unit\n`)
      else if (scenario === 'add') writeFileSync(join(REPO, paths[0]), `package fresh\n\nclass ${tok}\n`)
      else unlinkSync(join(REPO, delT.file))
      if (tool === 'accio-serve-changed') await ctx.serve.request('changed', {paths}, 60_000)
      const out = []
      for (const p of probes) out.push(await probe(tool, p, t0, WAIT, markAt))
      result.runs.push({scenario, tool, paths, probes: out, load: loadavg()[0]})
      console.log(`${scenario.padEnd(7)} ${tool.padEnd(20)} ${out.map(p => `${p.kind} ${p.correctAtMs == null ? 'STALE' : p.correctAtMs.toFixed(0) + ' ms'}${p.first.ok ? '' : ` (first wrong, ${p.attempts} asks)`}`).join(', ')}`)
      restore()
      if (tool === 'accio-serve-changed') await ctx.serve.request('changed', {paths}, 60_000)
      save()
      // Let every tool take in the restore before the next change.
      await Bun.sleep(3000)
    }
  }
  await stopServers()

  if (SCENARIOS.includes('move')) {
    const rev = gitOut('rev-parse', opts.move).trim()
    if (!rev) throw new Error(`no revision ${opts.move}`)
    const diff = gitOut('diff', '--name-status', '--no-renames', rev, head0).split('\n').filter(Boolean).map(l => l.split('\t'))
    // A Kotlin file when there is one, else any file: a short move may add or delete none.
    const pick = st => (diff.find(([s, f]) => s === st && f.endsWith('.kt')) ?? diff.find(([s]) => s === st))?.[1]
    const onlyHead = pick('A')
    const onlyRev = pick('D')
    if (!onlyHead || !onlyRev) throw new Error(`between ${opts.move} and HEAD no file was ${onlyHead ? 'deleted' : 'added'}: pick a longer move`)
    result.move = {rev, spec: opts.move, changedFiles: diff.length, onlyHead, onlyRev}
    console.log(`move to ${opts.move} (${rev.slice(0, 10)}): ${diff.length} changed files`)
    for (const tool of TOOLS.filter(t => ['accio', 'accio-serve', ...FSP_ARMS].includes(t))) {
      await startServers([tool])
      const legs = []
      for (const [to, present, absent, argv] of [[rev, onlyRev, onlyHead, ['checkout', '--detach', '--quiet', rev]], [head0, onlyHead, onlyRev, backTo()]]) {
        const srvPid = isFspArm(tool) ? ctx.fsp[tool].pid : tool === 'accio-serve' ? ctx.serve.pid : null
        // An accio server refreshes in a detached `accio index`: its sampler follows the new processes of the binary.
        const smp = !srvPid ? null : tool === 'fsp' ? sampleTree(srvPid, 48 * 2 ** 20, () => {}) : sampleTreeAndExe(srvPid, opts.accio, 48 * 2 ** 20, () => {})
        const disk0 = duBytes(isFspArm(tool) ? fspLauncher(tool, opts).store : process.env.ACCIO_HOME)
        const tc = performance.now()
        const co = git(...argv)
        if (co.exitCode !== 0) throw new Error(`git checkout ${to}: ${co.stderr.toString()}`)
        const t0 = performance.now()
        const checkoutMs = t0 - tc
        const wait = Number(opts['move-wait-ms'])
        const probes = [
          await probe(tool, {kind: 'file', q: present, present}, t0, wait),
          await probe(tool, {kind: 'file', q: absent, absent}, t0, wait),
        ]
        let readyMs = null
        if (isFspArm(tool)) {
          await fspReady(ctx.fsp[tool], {limitMs: wait})
          readyMs = performance.now() - t0
        }
        const mem = smp?.stop()
        legs.push({to, checkoutMs, probes, readyMs, peakRssKb: mem?.peakRssKb ?? null, diskBytes: [disk0, duBytes(isFspArm(tool) ? fspLauncher(tool, opts).store : process.env.ACCIO_HOME)], load: loadavg()[0]})
        console.log(`move ${tool.padEnd(12)} → ${to.slice(0, 10)}: checkout ${(checkoutMs / 1000).toFixed(1)} s, ${probes.map(p => `${p.present ? 'appears' : 'disappears'} ${p.correctAtMs == null ? 'STALE' : (p.correctAtMs / 1000).toFixed(1) + ' s'}`).join(', ')}${readyMs ? `, ready ${(readyMs / 1000).toFixed(1)} s` : ''}`)
      }
      result.runs.push({scenario: 'move', tool, legs})
      save()
      await stopServers()
    }
  }
}
finally {
  restore()
  if (gitHeadOf(REPO) !== head0 || (gitOut('symbolic-ref', '-q', '--short', 'HEAD').trim() || null) !== branch0) git(...backTo())
  await stopServers()
  result.headAtEnd = gitHeadOf(REPO)
  result.dirtyAtEnd = gitStatus(REPO)
  result.finishedAt = new Date().toISOString()
  save()
}
if (result.headAtEnd !== head0 || result.dirtyAtEnd.length) {
  console.error(`the checkout did not come back: HEAD ${result.headAtEnd}, dirty ${result.dirtyAtEnd.length}`)
  process.exit(1)
}
console.log(`→ ${opts.out}`)
