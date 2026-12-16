import {expect, test} from 'bun:test'
import {mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {killTree, parseTimeL, processTree, warmCheckout, psTimeS, sampleTreeAndExe} from '../lib/proc.mjs'

test('the rusage of /usr/bin/time -l: user and system CPU of the child, the peak RSS of one process', () => {
  const text = `fsp log line\n      231.45 real       812.30 user        97.12 sys\n          5368709120  maximum resident set size\n                   0  average shared memory size\n`
  expect(parseTimeL(text)).toEqual({userS: 812.3, sysS: 97.12, maxRssBytes: 5368709120})
  expect(parseTimeL('no report: the child was killed before time printed')).toBeNull()
})

test('the real /usr/bin/time -l is read as the fixture is', () => {
  const p = Bun.spawnSync(['/usr/bin/time', '-l', 'sh', '-c', 'i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done'])
  const r = parseTimeL(p.stderr.toString())
  expect(r.userS).toBeGreaterThan(0)
  expect(r.maxRssBytes).toBeGreaterThan(0)
})

test('killTree ends the child that runs under a wrapper, not only the wrapper', async () => {
  const p = Bun.spawn(['/usr/bin/time', '-l', 'sleep', '30'], {stderr: 'pipe'})
  let tree = []
  for (let i = 0; i < 50 && tree.length < 2; i++) {
    await Bun.sleep(20)
    tree = processTree(p.pid)
  }
  expect(tree.length).toBe(2)
  killTree(p.pid, 9)
  await p.exited
  await Bun.sleep(50)
  for (const {pid} of tree) expect(() => process.kill(pid, 0)).toThrow()
})

test('warmCheckout reads every tracked file and counts them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'warm-'))
  const git = (...a) => Bun.spawnSync(['git', '-C', dir, ...a])
  git('init', '-q')
  writeFileSync(join(dir, 'a.txt'), 'a')
  writeFileSync(join(dir, 'b c.txt'), 'b')
  writeFileSync(join(dir, 'untracked.txt'), 'u')
  git('add', 'a.txt', 'b c.txt')
  expect(warmCheckout(dir).files).toBe(2)
})

test('a ps time value is CPU seconds', () => {
  expect(psTimeS('0:01.50')).toBeCloseTo(1.5)
  expect(psTimeS('2:03.00')).toBeCloseTo(123)
  expect(psTimeS('1:00:00.00')).toBeCloseTo(3600)
  expect(psTimeS('1-00:00:01.00')).toBeCloseTo(86401)
})

test('the sampler follows a detached process of the binary', async () => {
  const root = Bun.spawn(['/bin/sleep', '60'])
  const smp = sampleTreeAndExe(root.pid, '/bin/sleep', 2 ** 30, () => {})
  // Started by no child of root: the binary path alone makes it ours.
  const other = Bun.spawn(['/bin/sleep', '60'])
  await Bun.sleep(600)
  expect(smp.others().map(p => p.pid)).toContain(other.pid)
  const m = smp.stop()
  expect(m.peakRssKb).toBeGreaterThan(0)
  root.kill()
  other.kill()
}, 30_000)
