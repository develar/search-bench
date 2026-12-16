// Process and disk measurements of a run: the RSS of a process tree, its CPU time, the bytes of a directory.
import {existsSync} from 'node:fs'

// A process and its live descendants, from one `ps` listing: [{pid, rssKb}].
export function processTree(root) {
  const out = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid=,rss=']).stdout.toString()
  const kids = new Map()
  const rss = new Map()
  for (const l of out.split('\n')) {
    const [pid, ppid, r] = l.trim().split(/\s+/).map(Number)
    if (!pid) continue
    rss.set(pid, r)
    if (!kids.has(ppid)) kids.set(ppid, [])
    kids.get(ppid).push(pid)
  }
  const tree = []
  const stack = [root]
  while (stack.length) {
    const p = stack.pop()
    if (rss.has(p)) tree.push({pid: p, rssKb: rss.get(p)})
    stack.push(...(kids.get(p) ?? []))
  }
  return tree
}

// The sum of RSS (KiB) over a process and its descendants.
export function treeRssKb(root) {
  return processTree(root).reduce((a, p) => a + p.rssKb, 0)
}

// Kills a process and its descendants, the children first. A tool measured under `/usr/bin/time` is the child of
// `time`: killing `time` alone would leave the tool running.
export function killTree(root, signal = 9) {
  for (const {pid} of processTree(root).reverse()) {
    try {
      process.kill(pid, signal)
    }
    catch {}
  }
}

// The rusage that `/usr/bin/time -l` (macOS) prints when its child exits: user and system CPU seconds of the child
// and of the children it waited for, and the peak RSS of one process in bytes. Null when the text has no report.
export function parseTimeL(text) {
  const num = re => {
    const m = re.exec(text)
    return m ? Number(m[1]) : null
  }
  const userS = num(/([\d.]+)\s+user\b/)
  const sysS = num(/([\d.]+)\s+sys\b/)
  if (userS == null || sysS == null) return null
  return {userS, sysS, maxRssBytes: num(/(\d+)\s+maximum resident set size/)}
}

// Reads every tracked file of a checkout once, so that a build starts with the checkout in the page cache whatever
// ran before: the first cold build would otherwise read the files from the disk and every later one from memory.
// A truly cold start (`purge`) needs root; a warm one is the same for every tool. Returns {files, ms}.
export function warmCheckout(dir) {
  const t0 = performance.now()
  const ls = Bun.spawnSync(['git', '-C', dir, 'ls-files', '-z'], {env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}})
  if (ls.exitCode !== 0) throw new Error(`git ls-files in ${dir}: ${ls.stderr.toString()}`)
  const files = ls.stdout.toString().split('\0').filter(Boolean).length
  // A gitlink (submodule) or a missing file makes `cat` complain: the rest is read all the same.
  Bun.spawnSync(['xargs', '-0', '-P', '8', '-n', '500', 'cat'], {cwd: dir, stdin: ls.stdout, stdout: 'ignore', stderr: 'ignore'})
  return {files, ms: performance.now() - t0}
}

// The CPU seconds of a `ps -o time` value: `[[dd-]hh:]mm:ss.cc`.
export function psTimeS(t) {
  const [days, rest] = t.includes('-') ? t.split('-') : ['0', t]
  return rest.split(':').map(Number).reduce((a, x) => a * 60 + x, 0) + Number(days) * 86400
}

// The processes of a binary that a server starts outside its tree (`accio fsp` builds its index in a detached
// `accio index`): every process whose command begins with `exe` and that was not alive at the start, with its
// descendants, and the tree of `rootPid`. Samples every 250 ms; `stop()` returns the peak RSS of them all, a thinned
// series, the CPU seconds (the last `time` seen of each process: a process that ends between two samples loses at
// most 250 ms) and `others()`, the live processes of `exe` outside the tree of `rootPid`.
export function sampleTreeAndExe(rootPid, exe, maxKb, onOver) {
  const list = () => Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid=,rss=,time=,command=']).stdout.toString().split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const [pid, ppid, rss, time, ...cmd] = l.split(/\s+/)
    return {pid: Number(pid), ppid: Number(ppid), rssKb: Number(rss), cpuS: psTimeS(time), cmd: cmd.join(' ')}
  })
  const before = new Set(list().filter(p => p.cmd.startsWith(exe)).map(p => p.pid))
  const cpu = new Map()
  let peak = 0
  const samples = []
  const t0 = performance.now()
  const ours = ps => {
    const kids = new Map()
    for (const p of ps) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p.pid)
    const byPid = new Map(ps.map(p => [p.pid, p]))
    const roots = [rootPid, ...ps.filter(p => p.cmd.startsWith(exe) && !before.has(p.pid)).map(p => p.pid)]
    const seen = new Set()
    const stack = [...roots]
    while (stack.length) {
      const pid = stack.pop()
      if (seen.has(pid) || !byPid.has(pid)) continue
      seen.add(pid)
      stack.push(...(kids.get(pid) ?? []))
    }
    return {all: [...seen].map(pid => byPid.get(pid)), tree: new Set(processTree(rootPid).map(p => p.pid))}
  }
  const tick = () => {
    const {all} = ours(list())
    const kb = all.reduce((a, p) => a + p.rssKb, 0)
    for (const p of all) cpu.set(p.pid, Math.max(cpu.get(p.pid) ?? 0, p.cpuS))
    peak = Math.max(peak, kb)
    if (samples.length < 20000) samples.push([Math.round(performance.now() - t0), kb])
    if (kb > maxKb) onOver(kb)
  }
  const timer = setInterval(tick, 250)
  return {
    others: () => {
      const {all, tree} = ours(list())
      return all.filter(p => !tree.has(p.pid) && p.cmd.startsWith(exe))
    },
    stop: () => {
      clearInterval(timer)
      tick()
      return {peakRssKb: peak, samples: samples.filter((_, i) => i % 8 === 0), cpuS: [...cpu.values()].reduce((a, b) => a + b, 0)}
    },
  }
}

// Samples the tree RSS of `rootPid` every 250 ms; calls `onOver(kb)` above `maxKb`. `stop()` returns the peak and a
// thinned series of [ms, kb].
export function sampleTree(rootPid, maxKb, onOver) {
  let peak = 0
  const samples = []
  const t0 = performance.now()
  const timer = setInterval(() => {
    const kb = treeRssKb(rootPid)
    peak = Math.max(peak, kb)
    if (samples.length < 20000) samples.push([Math.round(performance.now() - t0), kb])
    if (kb > maxKb) onOver(kb)
  }, 250)
  return {stop: () => (clearInterval(timer), {peakRssKb: peak, samples: samples.filter((_, i) => i % 8 === 0)})}
}

export function duBytes(dir) {
  if (!existsSync(dir)) return null
  const out = Bun.spawnSync(['du', '-sk', dir]).stdout.toString()
  return Number(out.split(/\s/)[0]) * 1024
}

// The cumulative CPU time of a process, from `ps -o time=`: [[dd-]hh:]mm:ss.cc.
export function cpuSeconds(pid) {
  const s = Bun.spawnSync(['ps', '-o', 'time=', '-p', String(pid)]).stdout.toString().trim()
  if (!s) return null
  let days = 0
  let rest = s
  if (rest.includes('-')) [days, rest] = [Number(rest.split('-')[0]), rest.split('-')[1]]
  let sec = 0
  for (const p of rest.split(':').map(Number)) sec = sec * 60 + p
  return days * 86400 + sec
}

// The lines of `git status --porcelain` of a checkout, untracked files included.
export function gitStatus(dir) {
  return Bun.spawnSync(['git', '-C', dir, 'status', '--porcelain'], {env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}}).stdout.toString().split('\n').filter(Boolean)
}

export function gitHeadOf(dir) {
  return Bun.spawnSync(['git', '-C', dir, 'rev-parse', 'HEAD']).stdout.toString().trim()
}

// Waits until every folder of an FSP server and its symbol index are ready; returns the last status.
export async function fspReady(srv, {limitMs = 3600_000, onStatus} = {}) {
  const t0 = performance.now()
  for (;;) {
    const st = (await srv.request('workspace/indexStatus', null, 120_000)).result
    onStatus?.(st, performance.now() - t0)
    const fs = st?.folders ?? []
    if (fs.length && fs.every(f => f.state === 'ready' && (!f.symbolIndex || f.symbolIndex.state === 'ready'))) return st
    if (fs.some(f => f.error)) throw new Error(`FSP folder error: ${JSON.stringify(fs.map(f => f.error))}`)
    if (performance.now() - t0 > limitMs) throw new Error(`FSP index not ready in ${limitMs} ms: ${JSON.stringify(st)}`)
    await Bun.sleep(200)
  }
}
