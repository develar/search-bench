// Process and disk measurements of a run: the RSS of a process tree, its CPU time, the bytes of a directory.
import {existsSync} from 'node:fs'

// The sum of RSS (KiB) over a process and its descendants.
export function treeRssKb(root) {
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
  let sum = 0
  const stack = [root]
  while (stack.length) {
    const p = stack.pop()
    sum += rss.get(p) ?? 0
    stack.push(...(kids.get(p) ?? []))
  }
  return sum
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
