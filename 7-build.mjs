#!/usr/bin/env bun
// Step 7: the cost of the index of each tool: build time, size on disk, peak memory, hot start, a second worktree.
// The phases run one after another, never in parallel, each with its own process-tree sampler.
//
// Usage: bun 7-build.mjs --a <worktree A> --b <worktree B> --fsp <fsp-server> --home <dir> [--phases accio-cold,fsp-cold,...]
// Phases: accio-cold, accio-noop, accio-second, accio-cold-nolibs (ACCIO_NO_LIBS=1 in a home of its own: the same
// files FSP indexes), fsp-cold, fsp-hot, fsp-second, fsp-resident, accio-resident, accio-serve-resident, and the
// phases of `accio fsp` as FSP's (lib/arms.mjs): accio-fsp-cold (an empty home of its own, `accio-home-fsp`),
// accio-fsp-hot (the restart), accio-fsp-second, accio-fsp-resident. An `accio fsp` record has `dataDirBytes`, its
// home, and no `parts`: accio's split of a home is the CLI's (`accio-cold`), the same index.
// Output: data/build-fsp.json (one record per phase; a rerun replaces the phases it ran), data/build-fsp/*.log. A build
// record has `parts`, its index on disk by what it holds (lib/disk.mjs), and `checkout`, the tracked files and bytes;
// an accio record also has `sizes`, accio's own bytes of each table (`accio stats --sizes`), when the binary has it.
//
// Both tools are measured alike: each build phase first reads the checkout it builds (`warm`, so the order of the
// phases does not decide whose files come from the disk), then runs under `/usr/bin/time -l`, whose rusage counts the
// CPU of the tool and of every child it waited for, and under a sampler of the RSS of its process tree.
import {existsSync, mkdirSync, readFileSync, writeFileSync, createWriteStream} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {loadavg} from 'node:os'
import {LspStdio} from './lib/lsp-stdio.mjs'
import {AccioServe} from './lib/accio-serve.mjs'
import {cpuSeconds, duBytes, killTree, parseTimeL, sampleTree, sampleTreeAndExe, treeRssKb, warmCheckout} from './lib/proc.mjs'
import {accioPart, checkoutSize, diskParts, fspPart} from './lib/disk.mjs'
import {fspLauncher} from './lib/arms.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    a: {type: 'string'},
    b: {type: 'string'},
    fsp: {type: 'string'},
    accio: {type: 'string', default: 'accio'},
    home: {type: 'string'},
    phases: {type: 'string', default: 'accio-cold,accio-noop,accio-second,fsp-cold,fsp-hot,fsp-second'},
    out: {type: 'string', default: join(HERE, 'data/build-fsp.json')},
    'max-rss-gib': {type: 'string', default: '48'},
  },
})
for (const k of ['a', 'b', 'fsp', 'home']) if (!opts[k]) throw new Error(`--${k} is required`)
const ACCIO_HOME = join(opts.home, 'accio-home')
const ACCIO_HOME_NOLIBS = join(opts.home, 'accio-home-nolibs')
const FSP_DATA = join(opts.home, 'fsp-data')
const ACCIO_HOME_FSP = join(opts.home, 'accio-home-fsp')
const launcher = (arm, wrap) => fspLauncher(arm, {fsp: opts.fsp, 'fsp-data': FSP_DATA, accio: opts.accio, 'accio-fsp-home': ACCIO_HOME_FSP}, {wrap})
// The logs of the phases beside the output: `data/build-fsp.json` → `data/build-fsp/`.
const LOGS = opts.out.replace(/\.json$/, '')
mkdirSync(LOGS, {recursive: true})
const MAX_RSS_KB = Number(opts['max-rss-gib']) * 1024 * 1024
const uri = p => 'file://' + p

const results = existsSync(opts.out) ? JSON.parse(readFileSync(opts.out, 'utf8')) : {}
const save = () => writeFileSync(opts.out, JSON.stringify(results, null, 2))

const sampler = (pid, onOver) => sampleTree(pid, MAX_RSS_KB, onOver)
// The tracked files of a checkout and their bytes, once per run: the measure the index on disk is set against.
const sizes = new Map()
const checkout = dir => sizes.get(dir) ?? sizes.set(dir, checkoutSize(dir)).get(dir)

// --- accio phases: `accio index` under /usr/bin/time -l
async function accioIndex(phase, cwd, {home = ACCIO_HOME, env: extra = {}} = {}) {
  const log = join(LOGS, `${phase}.log`)
  const env = {...process.env, ACCIO_HOME: home, GIT_OPTIONAL_LOCKS: '0', ACCIO_TIMING: '1', ...extra}
  delete env.ACCIO_IDE
  const warm = warmCheckout(cwd)
  const t0 = performance.now()
  const load0 = loadavg()[0]
  const p = Bun.spawn(['/usr/bin/time', '-l', opts.accio, 'index'], {cwd, env, stdout: 'pipe', stderr: 'pipe'})
  let killed = null
  const s = sampler(p.pid, kb => {
    killed = `tree RSS ${(kb / 1048576).toFixed(1)} GiB over the limit`
    killTree(p.pid, 9)
  })
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const code = await p.exited
  const wallMs = performance.now() - t0
  const mem = s.stop()
  writeFileSync(log, stdout + '\n--- stderr\n' + stderr)
  const rusage = parseTimeL(stderr)
  const stats = Bun.spawnSync([opts.accio, 'stats', '--no-build'], {cwd, env}).stdout.toString()
  // accio's own meter of its index (`accio stats --sizes`): the bytes of each table by tier (project, library) and
  // archive kind (shard, bm25, dense). A binary without the flag leaves the record without `sizes`.
  const sz = Bun.spawnSync([opts.accio, 'stats', '--no-build', '--sizes', '--format', 'json'], {cwd, env})
  let sizes = null
  if (sz.exitCode === 0) {
    try {
      sizes = JSON.parse(sz.stdout.toString()).sizes ?? null
    }
    catch {}
  }
  return {
    tool: 'accio', phase, cwd, exit: code, killed, wallMs, load: [load0, loadavg()[0]], warm,
    userS: rusage?.userS ?? null, sysS: rusage?.sysS ?? null, maxRssOfOneProcess: rusage?.maxRssBytes ?? null,
    peakTreeRssKb: mem.peakRssKb, rssSamples: mem.samples,
    homeBytes: duBytes(home), parts: diskParts(home, accioPart), checkout: checkout(cwd), sizes, stats: stats.slice(0, 6000), env: extra,
  }
}

// --- fsp phases: a stdio server with a persistent data dir, from `initialize` to the ready folder and symbol index
async function fspSession(phase, folders, {waitSymbols = true, arm = 'fsp'} = {}) {
  const log = createWriteStream(join(LOGS, `${phase}.log`))
  const l = launcher(arm, ['/usr/bin/time', '-l'])
  const cwd = folders[0].uri.slice(7)
  const warm = warmCheckout(cwd)
  const load0 = loadavg()[0]
  const t0 = performance.now()
  // Under `/usr/bin/time -l`, as `accio index` runs: the rusage at the exit counts the server and its children. The
  // pid of the client is the one of `time`; the RSS sampler walks the tree below it.
  const s = new LspStdio({command: l.command, cwd, env: l.env})
  let killed = null
  // `accio fsp` builds in a detached `accio index`, outside the tree of the server and the rusage of `time`: its
  // sampler follows every new process of the binary, and the CPU is the sampled one.
  const over = kb => {
    killed = `tree RSS ${(kb / 1048576).toFixed(1)} GiB over the limit`
    s.kill()
  }
  const smp = arm === 'fsp' ? sampler(s.pid, over) : sampleTreeAndExe(s.pid, opts.accio, MAX_RSS_KB, over)
  const ready = new Map()
  s.on('workspace/indexReady', (params, at) => {
    ready.set(params.uri, {...params, atMs: at - t0})
    log.write(`${((at - t0) / 1000).toFixed(1)} s indexReady ${JSON.stringify(params)}\n`)
  })
  const init = await s.initialize({searchFolders: folders})
  const initMs = performance.now() - t0
  const statusLog = []
  let symbolsReadyMs = null
  let folderReadyMs = null
  let last
  for (;;) {
    if (s.closed || killed) break
    const st = await s.request('workspace/indexStatus', null, 120000).catch(e => ({error: String(e)}))
    const at = performance.now() - t0
    last = st.result
    const fs = st.result?.folders ?? []
    if (statusLog.length < 2000) statusLog.push({atMs: Math.round(at), folders: fs.map(f => ({state: f.state, files: f.files, pendingOps: f.pendingOps, dataBytes: f.dataBytes, sym: f.symbolIndex}))})
    log.write(`${(at / 1000).toFixed(1)} s status ${JSON.stringify(fs.map(f => [f.state, f.files, f.pendingOps, f.dataBytes, f.symbolIndex?.state, f.error]))}\n`)
    const allReady = fs.length && fs.every(f => f.state === 'ready')
    if (allReady && folderReadyMs == null) folderReadyMs = at
    const symReady = fs.length && fs.every(f => !f.symbolIndex || f.symbolIndex.state === 'ready')
    if (allReady && symReady) {
      symbolsReadyMs = at
      break
    }
    if (allReady && !waitSymbols) break
    if (at > 4 * 3600_000) break
    await Bun.sleep(at < 10000 ? 200 : 1000)
  }
  // The build an FSP arm started in the background may outlive the ready status (libraries, embeddings): the phase
  // waits for it, so the next phase starts on a quiet host, and records when it ended.
  let builderDoneMs = null
  if (smp.others) {
    while (smp.others().length && performance.now() - t0 < 3600_000) await Bun.sleep(500)
    builderDoneMs = performance.now() - t0
  }
  const mem = smp.stop()
  for (const l of s.stderrLines) log.write(`stderr ${l.line}\n`)
  const readyLines = s.stderrLines.filter(l => /index ready/.test(l.line)).map(l => l.line)
  await s.shutdown()
  await s.stderrDone
  // The CPU from the start to the exit; the server idles from the ready index to the shutdown, a few ms of polling.
  const rusage = parseTimeL(s.stderr)
  log.write(`rusage ${JSON.stringify(rusage)}\n`)
  log.end()
  return {
    tool: arm, phase, folders: folders.map(f => f.uri), killed, load: [load0, loadavg()[0]], warm,
    serverInfo: init.serverInfo, capabilities: init.capabilities,
    initMs, folderReadyMs, symbolsReadyMs, indexReady: [...ready.values()], readyLines,
    cpuS: mem.cpuS ?? (rusage ? rusage.userS + rusage.sysS : null), cpuSource: mem.cpuS != null ? 'sampled' : 'rusage', builderDoneMs, userS: rusage?.userS ?? null, sysS: rusage?.sysS ?? null, maxRssOfOneProcess: rusage?.maxRssBytes ?? null,
    peakTreeRssKb: mem.peakRssKb, rssSamples: mem.samples,
    status: last, statusSamples: statusLog.filter((_, i) => i % 5 === 0),
    dataDirBytes: duBytes(l.store), ...(arm === 'fsp' ? {parts: diskParts(FSP_DATA, fspPart)} : {}), checkout: checkout(folders[0].uri.replace(/^file:\/\//, '')),
  }
}

// The resident cost of serving one and then two worktrees: the RSS of the idle server after a probe query.
async function fspResident(arm) {
  const l = launcher(arm, [])
  const out = {tool: arm, phase: `${arm}-resident`}
  for (const [label, folders] of [['one', [opts.a]], ['two', [opts.a, opts.b]]]) {
    const s = new LspStdio({command: l.command, cwd: opts.a, env: l.env})
    await s.initialize({searchFolders: folders.map((f, i) => ({uri: uri(f), name: 'w' + i}))})
    for (;;) {
      const fs = (await s.request('workspace/indexStatus', null, 120000)).result?.folders ?? []
      if (fs.length && fs.every(f => f.state === 'ready' && (!f.symbolIndex || f.symbolIndex.state === 'ready'))) break
      await Bun.sleep(500)
    }
    for (const f of folders) {
      await s.request('workspace/textSearch', {query: 'ApplicationManager', maxResults: 20, dirs: [uri(f)]}, 120000)
      await s.request('workspace/symbolSearch', {query: 'ApplicationManager', maxResults: 5, dirs: [uri(f)]}, 120000)
      await s.request('workspace/fileSearch', {query: 'PsiFile', maxResults: 20, dirs: [uri(f)]}, 120000)
    }
    await Bun.sleep(10000)
    const kb = []
    for (let i = 0; i < 10; i++) {
      kb.push(treeRssKb(s.pid))
      await Bun.sleep(1000)
    }
    out[label] = {folders, rssKb: kb.sort((x, y) => x - y)[5], cpuS: cpuSeconds(s.pid)}
    await s.shutdown()
  }
  out.dataDirBytes = duBytes(l.store)
  return out
}

const PHASES = {
  // A cold build: an empty ACCIO_HOME.
  'accio-cold': async () => {
    if (existsSync(ACCIO_HOME)) throw new Error(`${ACCIO_HOME} exists: a cold build needs an empty home`)
    mkdirSync(ACCIO_HOME, {recursive: true})
    return accioIndex('accio-cold', opts.a)
  },
  // The same checkout again, nothing changed: what a later session pays.
  'accio-noop': () => accioIndex('accio-noop', opts.a),
  // A second worktree of the same repository at the same commit, the same home.
  'accio-second': () => accioIndex('accio-second', opts.b),
  // A cold build without the libraries of the project: the checkout alone, the files FSP indexes.
  'accio-cold-nolibs': async () => {
    if (existsSync(ACCIO_HOME_NOLIBS)) throw new Error(`${ACCIO_HOME_NOLIBS} exists: a cold build needs an empty home`)
    mkdirSync(ACCIO_HOME_NOLIBS, {recursive: true})
    return accioIndex('accio-cold-nolibs', opts.a, {home: ACCIO_HOME_NOLIBS, env: {ACCIO_NO_LIBS: '1'}})
  },
  'fsp-cold': async () => {
    if (existsSync(FSP_DATA)) throw new Error(`${FSP_DATA} exists: a cold build needs an empty data dir`)
    mkdirSync(FSP_DATA, {recursive: true})
    return fspSession('fsp-cold', [{uri: uri(opts.a), name: 'A'}])
  },
  // A new server process over the persisted store of A.
  'fsp-hot': () => fspSession('fsp-hot', [{uri: uri(opts.a), name: 'A'}]),
  // A second worktree, seeded from A by `copyOf` (§4).
  'fsp-second': () => fspSession('fsp-second', [{uri: uri(opts.b), name: 'B', copyOf: uri(opts.a)}]),
  // The resident cost of serving one and then two worktrees: the RSS of the idle server after a probe query.
  'fsp-resident': () => fspResident('fsp'),
  'accio-fsp-cold': async () => {
    if (existsSync(ACCIO_HOME_FSP)) throw new Error(`${ACCIO_HOME_FSP} exists: a cold build needs an empty home`)
    mkdirSync(ACCIO_HOME_FSP, {recursive: true})
    return fspSession('accio-fsp-cold', [{uri: uri(opts.a), name: 'A'}], {arm: 'accio-fsp'})
  },
  // A new `accio fsp` process over the index the cold phase left: the restart.
  'accio-fsp-hot': () => fspSession('accio-fsp-hot', [{uri: uri(opts.a), name: 'A'}], {arm: 'accio-fsp'}),
  // A second worktree; `copyOf` is FSP's seed, which accio does not read: its own shared tables are its seed.
  'accio-fsp-second': () => fspSession('accio-fsp-second', [{uri: uri(opts.b), name: 'B', copyOf: uri(opts.a)}], {arm: 'accio-fsp'}),
  'accio-fsp-resident': () => fspResident('accio-fsp'),
  // The resident cost of `accio serve`, the server form: one process per worktree, idle after a few queries.
  'accio-serve-resident': async () => {
    const out = {tool: 'accio', phase: 'accio-serve-resident'}
    const servers = []
    for (const w of [opts.a, opts.b]) {
      const srv = new AccioServe({accio: opts.accio, cwd: w, env: {ACCIO_HOME}})
      await srv.init()
      for (const [m, p] of [['locate', {queries: ['ApplicationManager'], limit: '20'}], ['symbol', {names: ['ApplicationManager'], limit: '5'}], ['files', {patterns: ['PsiFile'], limit: '20'}]]) {
        const r = await srv.request(m, p, 600_000)
        if (r.error) throw new Error(`accio serve ${m} in ${w}: ${JSON.stringify(r.error)}`)
      }
      servers.push({w, srv})
    }
    await Bun.sleep(10000)
    // The median of ten samples a second apart.
    const samples = servers.map(() => [])
    for (let i = 0; i < 10; i++) {
      servers.forEach(({srv}, j) => samples[j].push(treeRssKb(srv.pid)))
      await Bun.sleep(1000)
    }
    const kb = samples.map(v => v.sort((x, y) => x - y)[5])
    out.one = {folders: [opts.a], rssKb: kb[0], cpuS: cpuSeconds(servers[0].srv.pid)}
    out.two = {folders: [opts.a, opts.b], rssKb: kb[0] + kb[1]}
    for (const {srv} of servers) await srv.close()
    return out
  },
  // The accio CLI has no server: each worktree that is queried gets an `accio watch --project <worktree>` process.
  'accio-resident': async () => {
    const env = {...process.env, ACCIO_HOME, GIT_OPTIONAL_LOCKS: '0'}
    delete env.ACCIO_IDE
    const watchers = () => {
      const out = Bun.spawnSync(['ps', '-A', '-o', 'pid=,rss=,command=']).stdout.toString()
      return out.split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+(\S*accio) watch --project (.+)$/.exec(l)).filter(Boolean)
        .map(m => ({pid: Number(m[1]), rssKb: Number(m[2]), project: m[4].trim()}))
    }
    const out = {tool: 'accio', phase: 'accio-resident'}
    for (const w of [opts.a, opts.b]) {
      for (const argv of [['locate', 'ApplicationManager', '--limit', '20'], ['symbol', 'ApplicationManager', '--limit', '5'], ['files', 'PsiFile', '--limit', '20']]) {
        Bun.spawnSync([opts.accio, ...argv], {cwd: w, env})
      }
    }
    await Bun.sleep(10000)
    const samples = []
    for (let i = 0; i < 10; i++) {
      samples.push(watchers().filter(x => x.project === opts.a || x.project === opts.b))
      await Bun.sleep(1000)
    }
    const per = p => {
      const v = samples.map(s => s.find(x => x.project === p)?.rssKb ?? 0).sort((x, y) => x - y)
      return v[5]
    }
    out.one = {folders: [opts.a], rssKb: per(opts.a)}
    out.two = {folders: [opts.a, opts.b], rssKb: per(opts.a) + per(opts.b)}
    out.watchers = samples.at(-1)
    out.homeBytes = duBytes(ACCIO_HOME)
    return out
  },
}

for (const ph of opts.phases.split(',').filter(Boolean)) {
  console.log(`${new Date().toISOString()} ${ph}: start, load ${loadavg()[0].toFixed(0)}`)
  const r = await PHASES[ph]()
  r.finishedAt = new Date().toISOString()
  results[ph] = r
  save()
  const gib = b => (b == null ? '–' : (b / 2 ** 30).toFixed(2) + ' GiB')
  const sec = ms => (ms == null ? '–' : (ms / 1000).toFixed(1) + ' s')
  if (ph.endsWith('-resident')) {
    console.log(`${r.finishedAt} ${ph}: one worktree ${gib(r.one.rssKb * 1024)}, two ${gib(r.two.rssKb * 1024)}`)
    continue
  }
  console.log(`${r.finishedAt} ${ph}: ${r.tool === 'accio' ? `wall ${sec(r.wallMs)}, user ${r.userS} s, exit ${r.exit}, home ${gib(r.homeBytes)}` : `folder ready ${sec(r.folderReadyMs)}, symbols ready ${sec(r.symbolsReadyMs)}, cpu ${r.cpuS} s, data ${gib(r.dataDirBytes)}`}, peak RSS ${gib(r.peakTreeRssKb * 1024)}${r.killed ? ', KILLED ' + r.killed : ''}`)
}
