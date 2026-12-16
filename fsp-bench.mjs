#!/usr/bin/env bun
// The FSP × accio benchmark in one command: a preflight, then each step in order with every path explicit, then the
// self-checks (step 15) and the report (step 8). A finished step leaves a marker with its inputs (the HEAD, the
// versions, the flags); a rerun skips a step whose marker matches, so a failed run resumes at the failed step.
//
// Usage: bun fsp-bench.mjs --a <worktree A> --b <worktree B, same commit> [--state ~/.cache/fsp-bench]
//          [--data data] [--report report] [--fsp-release v0.0.18] [--only run,grade] [--from fresh] [--force]
//          [--tools accio,accio-serve,fsp,accio-fsp]   the arms; `accio-fsp` is `accio fsp` (lib/arms.mjs), left out
//                      for an accio without the command
//          [--smoke]   a short run that tests the tooling: 2 queries of each kind, 1 rep, a move of 50 commits, 2 probes
//          [--dry-run] print the commands and stop
// A and B must be clean checkouts of the same commit that nothing else uses during the run (two leases of a pool).
import {existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {homedir, loadavg} from 'node:os'
import {join, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {gitHeadOf, gitStatus} from './lib/proc.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    a: {type: 'string'},
    b: {type: 'string'},
    state: {type: 'string', default: join(homedir(), '.cache/fsp-bench')},
    data: {type: 'string', default: join(HERE, 'data')},
    report: {type: 'string', default: join(HERE, 'report')},
    accio: {type: 'string', default: 'accio'},
    'fsp-release': {type: 'string', default: 'v0.0.18'},
    fsp: {type: 'string'},
    tools: {type: 'string', default: 'accio,accio-serve,fsp,accio-fsp'},
    only: {type: 'string'},
    from: {type: 'string'},
    force: {type: 'boolean', default: false},
    smoke: {type: 'boolean', default: false},
    'dry-run': {type: 'boolean', default: false},
    move: {type: 'string'},
    'min-free-gib': {type: 'string'},
  },
})
if (!opts.a || !opts.b) throw new Error('--a <worktree A> and --b <worktree B> are required')
const A = resolve(opts.a)
const B = resolve(opts.b)
const STATE = resolve(opts.state)
const DATA = resolve(opts.data)
const REPORT = resolve(opts.report)
const SMOKE = opts.smoke
const TOOLS = opts.tools.split(',')
const ACCIO_FSP = TOOLS.includes('accio-fsp')
const D = f => join(DATA, f)
const MARKS = D('fsp-bench')
mkdirSync(MARKS, {recursive: true})
mkdirSync(REPORT, {recursive: true})

// --- fsp-server: the release asset for this machine, checked against SHA256SUMS
const TARGET = {'darwin arm64': 'aarch64-apple-darwin', 'darwin x64': 'x86_64-apple-darwin', 'linux x64': 'x86_64-unknown-linux-gnu', 'linux arm64': 'aarch64-unknown-linux-gnu'}[`${process.platform} ${process.arch}`]
function fspServer() {
  if (opts.fsp) return resolve(opts.fsp)
  const dir = join(STATE, `fsp-${opts['fsp-release']}`)
  const find = () => existsSync(dir) && readdirSync(dir, {recursive: true}).map(String).find(f => f.endsWith('/fsp-server'))
  if (!find()) {
    if (!TARGET) throw new Error(`no fsp-server release for ${process.platform} ${process.arch}: pass --fsp`)
    mkdirSync(dir, {recursive: true})
    const dl = Bun.spawnSync(['gh', 'release', 'download', opts['fsp-release'], '-R', 'JetBrains/file-search-protocol', '-p', `fsp-server-*-${TARGET}.tar.gz`, '-p', 'SHA256SUMS', '--clobber'], {cwd: dir, stdout: 'inherit', stderr: 'inherit'})
    if (dl.exitCode !== 0) throw new Error('gh release download failed: the repository is internal, `gh auth login` with a JetBrains account')
  }
  const tar = readdirSync(dir).find(f => f.endsWith(`-${TARGET}.tar.gz`))
  if (tar) {
    const sums = readFileSync(join(dir, 'SHA256SUMS'), 'utf8')
    const want = sums.split('\n').find(l => l.endsWith(tar))?.split(/\s+/)[0]
    const got = new Bun.CryptoHasher('sha256').update(readFileSync(join(dir, tar))).digest('hex')
    if (!want || want !== got) throw new Error(`${tar}: SHA-256 ${got}, SHA256SUMS says ${want ?? 'nothing'}`)
    if (!find()) Bun.spawnSync(['tar', '-xzf', tar], {cwd: dir})
  }
  const f = find()
  if (!f) throw new Error(`no fsp-server in ${dir}`)
  return join(dir, f)
}

// --- preflight: what makes the numbers wrong or the run fail half way
const problems = []
const FSP = fspServer()
const version = cmd => Bun.spawnSync(cmd).stdout.toString().trim()
const pre = {
  at: new Date().toISOString(), a: A, b: B, state: STATE, smoke: SMOKE, load: loadavg(),
  bun: Bun.version, accio: version([opts.accio, '--version']), fsp: version([FSP, '--version']), fspPath: FSP,
  head: existsSync(A) ? gitHeadOf(A) : null, headB: existsSync(B) ? gitHeadOf(B) : null,
}
if (!pre.accio) problems.push(`${opts.accio} --version prints nothing`)
if (!pre.fsp) problems.push(`${FSP} --version prints nothing`)
if (ACCIO_FSP && Bun.spawnSync([opts.accio, 'fsp', '--help']).exitCode !== 0) problems.push(`${opts.accio} has no \`fsp\` command: pass --tools without accio-fsp`)
for (const [name, dir] of [['A', A], ['B', B]]) {
  if (!existsSync(join(dir, '.git'))) problems.push(`${name} ${dir} is no git checkout`)
  else if (gitStatus(dir).length) problems.push(`${name} ${dir} is not clean (git status --porcelain lists ${gitStatus(dir).length} paths)`)
}
if (pre.head && pre.headB && pre.head !== pre.headB) problems.push(`A is at ${pre.head}, B at ${pre.headB}: the worktree cost needs one commit`)
const freeGib = Number(Bun.spawnSync(['df', '-k', existsSync(STATE) ? STATE : homedir()]).stdout.toString().trim().split('\n').at(-1).split(/\s+/)[3]) / 2 ** 20
pre.freeGib = freeGib
const minFree = Number(opts['min-free-gib'] ?? (SMOKE ? 10 : 80))
if (freeGib < minFree) problems.push(`${freeGib.toFixed(0)} GiB free under ${STATE}, the run needs ${minFree}`)
// The accio CLI leaves an `accio watch` per worktree it queried. One under this run's `ACCIO_HOME` is ours, from a
// step before: it is stopped. Any other process that serves A or B belongs to someone else.
// A server is told by its executable: `accio watch|serve` (with `--project` or its working directory) or `fsp-server`
// (its working directory, as the steps start it); a shell whose command line names them is none.
const cwdOf = pid => Bun.spawnSync(['lsof', '-a', '-d', 'cwd', '-p', String(pid), '-Fn']).stdout.toString().split('\n').find(l => l.startsWith('n'))?.slice(1)
const servers = () => Bun.spawnSync(['ps', '-A', '-o', 'pid=,command=']).stdout.toString().split('\n').map(l => l.trim()).filter(Boolean)
  .map(l => {
    const [pid, exe, sub] = l.split(/\s+/)
    return {pid: Number(pid), exe: exe.split('/').at(-1), sub, line: l}
  })
  .filter(p => (p.exe === 'accio' && ['watch', 'serve', 'fsp'].includes(p.sub)) || p.exe === 'fsp-server')
  .filter(p => p.line.includes(A) || p.line.includes(B) || [A, B].includes(cwdOf(p.pid)))
const homeOf = pid => Bun.spawnSync(['ps', 'eww', '-o', 'command=', '-p', String(pid)]).stdout.toString().split(' ').find(w => w.startsWith('ACCIO_HOME='))?.slice(11)
const ownHomes = [join(STATE, 'accio-home'), join(STATE, 'accio-home-nolibs'), join(STATE, 'accio-home-fsp')]
const stopOwn = () => {
  for (const p of servers()) if (ownHomes.includes(homeOf(p.pid))) process.kill(p.pid)
}
stopOwn()
await Bun.sleep(500)
const foreign = servers()
if (foreign.length) problems.push(`processes already serve A or B: ${foreign.map(p => p.line).join('; ')}`)
if (!existsSync(D('calls.jsonl'))) problems.push(`${D('calls.jsonl')} is missing: run \`bun 1-extract.mjs\` (the agent calls of your session files)`)
if (!existsSync(D('corpus.jsonl'))) problems.push(`${D('corpus.jsonl')} is missing: run \`bun 3-corpus.mjs --seed 7\``)
writeFileSync(D('fsp-bench-preflight.json'), JSON.stringify(pre, null, 1))
console.log(`A ${A} @ ${pre.head?.slice(0, 10)}, ${pre.accio}, ${pre.fsp}, load ${pre.load[0].toFixed(0)}, ${freeGib.toFixed(0)} GiB free`)
if (problems.length) {
  console.error(`preflight:\n${problems.map(p => `- ${p}`).join('\n')}`)
  process.exit(2)
}

// --- the steps
const ACCIO_HOME = join(STATE, 'accio-home')
const FSP_DATA = join(STATE, 'fsp-data')
const ENV = {BENCH_REPO: A, BENCH_UNIVERSE: D('universe-fsp.txt'), ACCIO_HOME}
const fspArgs = ['--fsp', FSP, '--fsp-data', FSP_DATA]
// The steps that run the arm (run, fresh) also take its home; the FSP-only steps (structure, libs, capabilities) do not.
const armArgs = [...fspArgs, ...(ACCIO_FSP ? ['--accio-fsp-home', join(STATE, 'accio-home-fsp')] : [])]
const accioArgs = ['--accio', opts.accio]
const smoke = (full, short) => (SMOKE ? short : full)
const reps = smoke('3', '1')
// A smoke run takes the first two queries of each kind.
const smokeQids = () => {
  const corpus = readFileSync(D('corpus.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  return ['text', 'regex', 'file', 'symbol'].flatMap(k => corpus.filter(e => e.kind === k).slice(0, 2).map(e => e.qid)).join(',')
}
const STEPS = [
  // The build phases need empty homes for the cold builds: a rerun of `build` starts from a new state directory.
  ['build', ['7-build.mjs', '--a', A, '--b', B, '--fsp', FSP, '--home', STATE, ...accioArgs, '--out', D('build-fsp.json'),
    '--phases', ['accio-cold,accio-noop,accio-second,accio-cold-nolibs,fsp-cold,fsp-hot,fsp-second,fsp-resident,accio-resident,accio-serve-resident',
      ...(ACCIO_FSP ? ['accio-fsp-cold,accio-fsp-hot,accio-fsp-second,accio-fsp-resident'] : [])].join(',')]],
  ['run', ['4-run.mjs', '--tools', TOOLS.join(','), '--kinds', 'text,regex,file,symbol', ...armArgs, ...accioArgs, '--reps', reps,
    '--corpus', D('corpus.jsonl'), '--out', D('runs-fsp.jsonl'), '--meta', D('run-meta-fsp.json'), '--snapshot', D('snapshot-fsp'), ...(SMOKE ? ['--qid', smokeQids()] : [])]],
  ['grade', ['5-grade.mjs', '--corpus', D('corpus.jsonl'), '--runs', D('runs-fsp.jsonl'), '--meta', D('run-meta-fsp.json'), '--snapshot', D('snapshot-fsp'),
    '--grades', D('grades-fsp.jsonl'), '--out', join(REPORT, 'compare-fsp.md')]],
  ['structure', ['9-structure.mjs', ...fspArgs, ...accioArgs, '--reps', reps, '--out', D('structure-fsp.json')]],
  ['coverage', ['10-coverage.mjs', '--calls', D('calls.jsonl'), '--out', D('coverage-fsp.json')]],
  ['facts', ['11-accio-facts.mjs', ...accioArgs, '--floor', D('accio-floor-fsp.json'), '--libs', D('accio-libs-fsp.json')]],
  ['fresh', ['12-fresh.mjs', ...armArgs, ...accioArgs, '--tools', ['fsp,fsp-mark,accio,accio-serve,accio-serve-changed', ...(ACCIO_FSP ? ['accio-fsp,accio-fsp-mark'] : [])].join(','), '--move', opts.move ?? smoke('HEAD~10000', 'HEAD~50'), '--out', D('fresh-fsp.json'), ...(SMOKE ? ['--wait-ms', '15000'] : [])]],
  ['libs', ['13-libs.mjs', ...fspArgs, ...accioArgs, '--calls', D('calls.jsonl'), '--n', smoke('8', '2'), '--reps', reps, ...(SMOKE ? ['--names', 'kotlinx.coroutines.CoroutineScope'] : []), '--out', D('libs-fsp.json')]],
  ['capabilities', ['14-capabilities.mjs', ...accioArgs, ...fspArgs, '--calls', D('calls.jsonl'), '--reps', reps, ...(SMOKE ? ['--substitutes', 'references:3,implementations:1'] : []), '--out', D('capabilities-fsp.json')]],
  ['html', ['8-html-fsp.mjs', '--build', D('build-fsp.json'), '--grades', D('grades-fsp.jsonl'), '--meta', D('run-meta-fsp.json'), '--runs', D('runs-fsp.jsonl'),
    '--floor', D('accio-floor-fsp.json'), '--libs', D('accio-libs-fsp.json'), '--coverage', D('coverage-fsp.json'), '--structure', D('structure-fsp.json'),
    '--universe', D('universe-fsp.txt'), '--fresh', D('fresh-fsp.json'), '--libs-probes', D('libs-fsp.json'), '--capabilities', D('capabilities-fsp.json'),
    '--out', join(REPORT, 'compare-fsp.html')]],
  ...(ACCIO_FSP ? [['arms', ['18-arms.mjs', '--data', DATA, '--out', join(REPORT, 'compare-arms')]]] : []),
  ['check', ['15-check.mjs', '--data', DATA, '--report', REPORT, '--corpus', D('corpus.jsonl'), '--reps', reps,
    '--require', 'build,runs,structure,coverage,fresh,libs,capabilities,numbers']],
]
// A step that stopped half way leaves part of its output: `run` resumes at the first query without a `done` record
// (the records of a query it was in are dropped), `build` runs the phases it has no record of. `--force` starts over.
// Only the same measurement resumes: `<step>.started.json` names the checkout, the versions and the state of the one
// that wrote the output, and output of another (an older run in the same `--data`) is refused, never mixed in.
const measurement = {head: pre.head, accio: pre.accio, fsp: pre.fsp, state: STATE}
function ownOutput(name, file) {
  if (opts.force || !existsSync(file)) return
  const started = join(MARKS, `${name}.started.json`)
  const was = existsSync(started) ? JSON.parse(readFileSync(started, 'utf8')) : null
  if (JSON.stringify(was) !== JSON.stringify(measurement)) {
    throw new Error(`${file} holds the output of ${was ? `another measurement (${JSON.stringify(was)})` : 'a run without a start record'}: pass a fresh --data (and --state), or --force to start over`)
  }
}
function prepare(name, argv) {
  if (name === 'run') ownOutput(name, D('runs-fsp.jsonl'))
  if (name === 'build') ownOutput(name, D('build-fsp.json'))
  if (name === 'run') {
    const runs = D('runs-fsp.jsonl')
    if (opts.force) rmSync(runs, {force: true})
    else if (existsSync(runs)) {
      const lines = readFileSync(runs, 'utf8').split('\n').filter(Boolean)
      const done = new Set(lines.map(l => JSON.parse(l)).filter(r => r.pass === 'done').map(r => r.qid))
      writeFileSync(runs, lines.filter(l => done.has(JSON.parse(l).qid)).map(l => l + '\n').join(''))
      argv.push('--resume')
      console.log(`run: ${done.size} queries done, resuming`)
    }
  }
  if (name === 'build') {
    const out = D('build-fsp.json')
    if (opts.force) {
      if (['accio-home', 'accio-home-nolibs', 'accio-home-fsp', 'fsp-data'].some(d => existsSync(join(STATE, d)))) throw new Error(`--force rebuilds from empty homes: move ${STATE} away first`)
      rmSync(out, {force: true})
    }
    const have = existsSync(out) ? Object.keys(JSON.parse(readFileSync(out, 'utf8'))) : []
    const i = argv.indexOf('--phases')
    const left = argv[i + 1].split(',').filter(p => !have.includes(p))
    argv[i + 1] = left.join(',')
    if (have.length) console.log(`build: phases done ${have.join(', ')}; left ${left.join(', ') || 'none'}`)
  }
}

// The code of a step: its script and the library it imports, so an edited step runs again.
const codeHash = script => {
  const h = new Bun.CryptoHasher('sha256')
  for (const f of [script, ...readdirSync(join(HERE, 'lib')).filter(f => f.endsWith('.mjs')).sort().map(f => join('lib', f))]) h.update(readFileSync(join(HERE, f)))
  return h.digest('hex').slice(0, 16)
}

const names = STEPS.map(([n]) => n)
for (const n of [...(opts.only?.split(',') ?? []), ...(opts.from ? [opts.from] : [])]) if (!names.includes(n)) throw new Error(`no step ${n}; the steps: ${names.join(', ')}`)
const selected = opts.only ? new Set(opts.only.split(',')) : new Set(names.slice(opts.from ? names.indexOf(opts.from) : 0))

for (const [name, argv] of STEPS) {
  if (!selected.has(name)) continue
  // The inputs as given, before `prepare` adds `--resume` or narrows the phases.
  const inputs = {head: pre.head, accio: pre.accio, fsp: pre.fsp, argv: [...argv], code: codeHash(argv[0])}
  const mark = join(MARKS, `${name}.done.json`)
  // The checks read the data of every step: they always run.
  if (name !== 'check' && !opts.force && existsSync(mark) && JSON.stringify(JSON.parse(readFileSync(mark, 'utf8')).inputs) === JSON.stringify(inputs)) {
    console.log(`= ${name}: done with these inputs (${mark}), skipped`)
    continue
  }
  prepare(name, argv)
  console.log(`\n> ${name}: bun ${argv.join(' ')}`)
  if (opts['dry-run']) continue
  writeFileSync(join(MARKS, `${name}.started.json`), JSON.stringify(measurement))
  const t0 = performance.now()
  const p = Bun.spawnSync(['bun', join(HERE, argv[0]), ...argv.slice(1)], {cwd: HERE, env: {...process.env, ...ENV}, stdout: 'inherit', stderr: 'inherit'})
  if (p.exitCode !== 0) {
    stopOwn()
    console.error(`\n${name} failed (exit ${p.exitCode}); fix it and rerun: finished steps are skipped`)
    process.exit(p.exitCode || 1)
  }
  writeFileSync(mark, JSON.stringify({at: new Date().toISOString(), ms: performance.now() - t0, load: loadavg()[0], inputs}, null, 1))
}
// The watchers the CLI steps started end with the run.
stopOwn()
if (!opts['dry-run']) console.log(`\nreport: ${join(REPORT, 'compare-fsp.html')}${ACCIO_FSP ? `, ${join(REPORT, 'compare-arms.html')}` : ''}`)
