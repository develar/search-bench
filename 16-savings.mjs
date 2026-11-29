#!/usr/bin/env bun
// Step 16: what accio saved the agents of these sessions against the rg they would have typed. A seeded sample of the
// accio calls of step 1, per repository and kind, runs again on a checkout of each repository: the accio call as the
// agent typed it (flags, scope, the pipe after it) and its rg substitute (lib/shell.mjs). Each record holds what the
// agent sees of both (bytes after the pipe and Bash's cap), their time, and the turns rg needs more: a narrower search
// when its output does not show a file of accio's answer, a Read for source accio printed, a search per level of a
// call tree. Then, from the call's session file, how many model requests the answer stayed in context for. Step 17
// turns the records into tokens and time and scales them to every call.
//
// Usage: bun 16-savings.mjs --repo idea=<checkout> --repo accio=<checkout> --repo branch-deck=<checkout>
//          [--calls data/calls.jsonl] [--per-stratum 30] [--since 2026-11-15] [--seed 7] [--reps 3] [--out data/savings.jsonl]
import {appendFileSync, existsSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {homedir, loadavg, tmpdir} from 'node:os'
import {dirname, join, relative, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {lines, readJsonl} from './lib/jsonl.mjs'
import {checkoutRoot, repoOf} from './lib/paths.mjs'
import {gitHeadOf, gitStatus} from './lib/proc.mjs'
import {median, rng, sample} from './lib/stats.mjs'
import {SOURCE_KINDS, answerFiles, callDir, answerHasLibrary, bashView, pipeSuffix, readFileBytes, rgFiles, rgPlan, sourceShown, treeLevels} from './lib/shell.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    repo: {type: 'string', multiple: true, default: []},
    calls: {type: 'string', default: join(HERE, 'data/calls.jsonl')},
    'per-stratum': {type: 'string', default: '30'},
    'per-repo': {type: 'string', multiple: true, default: []},
    since: {type: 'string', default: ''},
    seed: {type: 'string', default: '7'},
    reps: {type: 'string', default: '3'},
    accio: {type: 'string', default: 'accio'},
    rg: {type: 'string', default: 'rg'},
    root: {type: 'string', default: join(homedir(), '.claude/projects')},
    out: {type: 'string', default: join(HERE, 'data/savings.jsonl')},
    meta: {type: 'string', default: ''},
    resume: {type: 'boolean', default: false},
  },
})
const META = opts.meta || opts.out.replace(/\.jsonl$/, '-meta.json')
const REPOS = Object.fromEntries(opts.repo.map(s => s.split(/=(.*)/s).slice(0, 2)))
if (!Object.keys(REPOS).length) throw new Error('--repo name=<checkout> is required, once per repository')
for (const [name, dir] of Object.entries(REPOS)) {
  if (!existsSync(dir)) throw new Error(`--repo ${name}: ${dir} does not exist`)
  const dirty = gitStatus(dir)
  if (dirty.length) throw new Error(`--repo ${name}: ${dir} is not clean (${dirty.slice(0, 3).join('; ')})`)
}
const ENV = {...process.env, GIT_OPTIONAL_LOCKS: '0'}
delete ENV.ACCIO_IDE
const TIMEOUT_MS = 120_000 // Bash's default timeout
// Flags whose call cannot run again here: another project's sources, an older revision, help.
const UNREPLAYABLE = ['--project', '--ref', '--help', '--init']
const KINDS = ['text', 'regex', 'file', 'symbol', 'references', 'implementations', 'semantic', 'context', 'trace', 'impact', 'tests']

// --- the sample
const calls = (await readJsonl(opts.calls)).filter(c => c.tool === 'accio' && KINDS.includes(c.kind))
for (const c of calls) c.repo = repoOf(callDir(c))
const inRepos = calls.filter(c => REPOS[c.repo])
calls.length = 0
calls.push(...inRepos)
const key = c => JSON.stringify([c.repo, c.sub, c.args?.q, c.args?.scope, c.args?.flags])
const strata = new Map()
for (const c of calls) {
  const k = `${c.repo} ${c.kind}`
  if (!strata.has(k)) strata.set(k, {calls: 0, byOutcome: {}, candidates: new Map()})
  const s = strata.get(k)
  s.calls++
  s.byOutcome[c.outcome] = (s.byOutcome[c.outcome] ?? 0) + 1
  const answered = (c.outcome === 'ok' || c.outcome === 'cut') && ((c.hits ?? 0) > 0 || (c.hitsAtLeast ?? 0) > 0)
  const flags = Object.keys(c.args?.flags ?? {})
  if (!answered || flags.some(f => UNREPLAYABLE.includes(f))) continue
  if (c.kind !== 'file' && !c.args?.q) continue
  if (opts.since && (c.tsStart ?? '') < opts.since) continue
  if (!s.candidates.has(key(c))) s.candidates.set(key(c), c)
}
const rand = rng(Number(opts.seed))
const PER = Number(opts['per-stratum'])
// A slower repository may take fewer calls a stratum (`--per-repo idea=12`): rg over 280k files takes a minute.
const PER_REPO = Object.fromEntries(opts['per-repo'].map(s => s.split('=')).map(([r, n]) => [r, Number(n)]))
const picked = []
for (const [k, s] of [...strata].sort()) {
  // More candidates than are asked: a name that left the checkout since the call is passed over.
  s.order = sample([...s.candidates.values()], s.candidates.size, rand)
  picked.push([k, s])
}

const done = new Set()
if (opts.resume && existsSync(opts.out)) for (const r of await readJsonl(opts.out)) done.add(r.id)
else writeFileSync(opts.out, '')

// --- running a call both ways
function spawn(argv, cwd, stdin) {
  const t0 = performance.now()
  const p = Bun.spawnSync(argv, {cwd, env: ENV, stdin: stdin == null ? 'ignore' : Buffer.from(stdin), timeout: TIMEOUT_MS, maxBuffer: 1 << 30})
  return {ms: performance.now() - t0, out: p.stdout?.toString() ?? '', err: p.stderr?.toString() ?? '', code: p.exitCode, timedOut: p.signalCode === 'SIGTERM'}
}

// The output the agent's pipe makes of a text, through the same shell filters. The text goes through a file: a filter
// that stops reading early (`head`) would leave a write into its stdin hanging.
const PIPE_IN = join(tmpdir(), `savings-pipe-${process.pid}.txt`)
function piped(text, suffix, cwd) {
  if (!suffix) return text
  writeFileSync(PIPE_IN, text)
  const p = Bun.spawnSync(['sh', '-c', `(${suffix}) < ${PIPE_IN}`], {cwd, env: ENV, stdin: 'ignore', timeout: TIMEOUT_MS, maxBuffer: 1 << 30})
  return p.stdout.toString()
}

function timed(argv, cwd, reps) {
  const first = spawn(argv, cwd)
  const ms = [first.ms]
  // A slow rg over a big checkout is timed once: its spread is small against its size.
  const n = first.ms > 2000 ? 1 : reps
  for (let i = 1; i < n; i++) ms.push(spawn(argv, cwd).ms)
  return {...first, ms: median(ms), reps: ms.length}
}

function accioArgv(c, json) {
  const argv = [c.sub]
  if (c.args.q) argv.push(c.args.q)
  for (const s of c.args.scope ?? []) argv.push('--scope', s)
  for (const [f, v] of Object.entries(c.args.flags ?? {})) {
    if (json && (f === '--format' || f === '--plain')) continue
    argv.push(...(v === true ? [f] : [f, String(v)]))
  }
  if (json) argv.push('--format', 'json')
  return argv
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  }
  catch {
    return null
  }
}

// The directory the call ran in, inside the replay checkout.
function runDir(c, repoDir) {
  const abs = callDir(c)
  const root = checkoutRoot(abs) ?? checkoutRoot(c.cwd)
  if (!root || !abs.startsWith(root)) return repoDir
  return join(repoDir, abs.slice(root.length + 1))
}

// A file of accio's answer (repository-relative or relative to the call's directory) against rg's (relative to the
// call's directory): the same file when one path ends with the other at a segment.
const norm = p => p.replace(/^\.\//, '')
const sameFile = (a, b) => a === b || a.endsWith('/' + b) || b.endsWith('/' + a)
// A directory of a `files` answer shows when rg lists a file in it.
const shows = (files, t) => [...files].some(f => (t.endsWith('/') ? ('/' + norm(f)).includes('/' + norm(t)) : sameFile(norm(f), norm(t))))

function rgRun(plan, cwd, suffix) {
  if (plan.files) {
    const r = timed([opts.rg, '--files', ...plan.files.globs, ...plan.files.paths], cwd, Number(opts.reps))
    const out = r.out.split('\n').filter(p => p && plan.files.test(p)).join('\n') + '\n'
    return {...r, out}
  }
  return timed([opts.rg, ...plan.argv.slice(1)], cwd, Number(opts.reps))
}

function withPaths(plan, paths) {
  if (plan.files) return {...plan, files: {...plan.files, paths}}
  return {...plan, argv: [...plan.args, ...paths]}
}

const levelsOf = obj => {
  const a = Array.isArray(obj) ? obj[0] : obj
  if (a?.roots) return treeLevels(obj)
  if (Array.isArray(a?.files)) {
    const by = []
    for (const f of a.files) for (const s of f.symbols ?? []) if (s.depth >= 1 && s.name) (by[s.depth - 1] ??= new Set()).add(s.name)
    return by.map(s => [...(s ?? [])])
  }
  return []
}

function replay(c, repoDir) {
  const cwd = runDir(c, repoDir)
  if (!existsSync(cwd)) return {skip: 'cwd gone'}
  const suffix = pipeSuffix(c.raw, c.sub, c.args.q)
  if (suffix?.unreplayable) return {skip: `pipe into ${suffix.unreplayable}`}

  const json = parseJson(spawn([opts.accio, ...accioArgv(c, true)], cwd).out)
  if (!json) return {skip: 'accio json unparsed'}
  const files = answerFiles(json)
  const library = answerHasLibrary(json)
  if (!files.length && !library) return {skip: 'no longer answered'}

  const a = timed([opts.accio, ...accioArgv(c, false)], cwd, Number(opts.reps))
  const aView = bashView(piped(a.out + a.err, suffix, cwd))

  // A scope the agent wrote from the checkout's root while it stood in a subdirectory: accio read it from the root,
  // and so does the agent's rg.
  const scope = (c.args.scope ?? []).map(x => x.startsWith('!') || /[*?[{]/.test(x) || existsSync(join(cwd, x)) || !existsSync(join(repoDir, x)) ? x : relative(cwd, join(repoDir, x)) || '.')
  const plan = rgPlan({...c, args: {...c.args, scope}})
  if (plan.unsupported) return {skip: `no rg form: ${plan.unsupported}`}
  const r = rgRun(plan, cwd, suffix)
  const rgError = r.code === 2 || r.timedOut ? (r.timedOut ? 'timeout' : r.err.split('\n')[0].slice(0, 200)) : null
  const full = r.out + (r.code === 2 ? r.err : '')
  const rView = bashView(piped(full, suffix, cwd))

  // The found check: the first files of accio's answer, in rg's view. rg prints no path when it searches one file:
  // every line it prints is that file's.
  const only = plan.argv && plan.argv.length - plan.args.length === 1 ? plan.argv.at(-1) : null
  const one = only && existsSync(join(cwd, only)) && statSync(join(cwd, only)).isFile() ? only : null
  const filesIn = text => (one ? new Set(text.trim() ? [one] : []) : rgFiles(text))
  const targets = files.slice(0, 5)
  const seen = filesIn(rView.text)
  const missing = targets.filter(t => !shows(seen, t))
  const extra = {turns: 0, ms: 0, bytes: 0, notes: [], levelTurns: 0, levelMs: 0, levelBytes: 0, libraryTurns: 0}
  if (missing.length) {
    const inFull = filesIn(full)
    const reachable = missing.filter(t => shows(inFull, t))
    if (reachable.length) {
      // The narrowest search the agent could make next: the directories of the files it did not see. It knows them
      // only by luck: the rerun is the least the miss costs.
      const dirs = [...new Set(reachable.map(t => {
        const abs = existsSync(join(repoDir, t)) ? join(repoDir, t) : join(cwd, t)
        return relative(cwd, dirname(abs)) || '.'
      }))]
      const n = rgRun(withPaths(plan, dirs), cwd, suffix)
      const nView = bashView(piped(n.out, suffix, cwd))
      extra.turns++
      extra.ms += n.ms
      extra.bytes += Buffer.byteLength(nView.text)
      extra.notes.push(`narrow to ${dirs.length} dir(s)`)
    }
    if (reachable.length < missing.length) {
      // A file the text holds nowhere (an override, an alias, a caller through a supertype): one more turn at least.
      extra.turns++
      extra.notes.push(`${missing.length - reachable.length} file(s) the text does not hold`)
    }
  }
  // The habit variant: an agent that put no pipe after accio would cut a grep at 100 lines. Then a file past the cut
  // is one more search, in its directories, cut the same way.
  let head = null
  if (!suffix) {
    const cut100 = t => t.split('\n').slice(0, 100).join('\n')
    const v = cut100(full)
    const miss100 = targets.filter(t => !shows(filesIn(v), t))
    const reach100 = miss100.filter(t => shows(filesIn(full), t))
    head = {bytes: Buffer.byteLength(v), missing: miss100.length, turns: 0, extraBytes: 0, ms: 0}
    if (reach100.length) {
      const dirs = [...new Set(reach100.map(t => relative(cwd, dirname(existsSync(join(repoDir, t)) ? join(repoDir, t) : join(cwd, t))) || '.'))]
      const n = rgRun(withPaths(plan, dirs), cwd, null)
      head.turns++
      head.ms += n.ms
      head.extraBytes += Buffer.byteLength(cut100(n.out))
    }
    if (reach100.length < miss100.length) head.turns++
  }
  if (library && !files.length) {
    extra.turns++
    extra.libraryTurns++
    extra.notes.push('answer in a library')
  }
  // Call trees: a search per level below the first, for the names of the level above.
  const levels = c.kind === 'trace' || c.kind === 'impact' ? levelsOf(json) : []
  for (let k = 1; k < levels.length; k++) {
    const names = (levels[k - 1] ?? []).slice(0, 30)
    if (!names.length) break
    const l = timed([opts.rg, '-n', '-w', ...names.flatMap(n => ['-e', n.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')])], cwd, 1)
    const lb = Buffer.byteLength(bashView(l.out).text)
    extra.turns++
    extra.ms += l.ms
    extra.bytes += lb
    extra.levelTurns++
    extra.levelMs += l.ms
    extra.levelBytes += lb
    extra.notes.push(`level ${k + 1}: ${names.length} name(s)`)
  }
  // Source accio printed: the Read calls an agent without accio makes for it, unless it read the file anyway.
  let read = null
  if (SOURCE_KINDS.has(c.kind)) {
    const shown = sourceShown(aView.text)
    if (shown.lines) {
      const bodied = files.slice(0, Math.max(1, shown.blocks))
      const readAnyway = bodied.filter(f => (c.followups ?? []).some(x => sameFile(x, f)))
      const share = (bodied.length - readAnyway.length) / bodied.length
      let wholeBytes = 0
      for (const f of bodied) {
        if (readAnyway.includes(f)) continue
        const p = [join(repoDir, f), join(cwd, f)].find(existsSync)
        if (p) wholeBytes += readFileBytes(readFileSync(p, 'utf8'))
      }
      read = {lines: shown.lines, blocks: shown.blocks, files: bodied.length, readAnyway: readAnyway.length, minBytes: Math.round(shown.readBytes * share), wholeBytes, turns: share > 0 ? 1 : 0}
    }
  }
  return {
    cwd: relative(repoDir, cwd), suffix,
    accio: {argv: accioArgv(c, false), ms: a.ms, reps: a.reps, bytes: Buffer.byteLength(aView.text), rawBytes: Buffer.byteLength(a.out + a.err), cut: aView.cut, files: files.length, library},
    rg: {argv: plan.files ? ['rg', '--files', ...plan.files.globs, ...plan.files.paths, `| rg -i ${JSON.stringify(c.args.q)}`] : plan.argv, ms: r.ms, reps: r.reps, bytes: Buffer.byteLength(rView.text), rawBytes: Buffer.byteLength(full), cut: rView.cut, error: rgError},
    found: {targets: targets.length, missing: missing.length},
    extra, read, head,
    heads: {accio: aView.text.slice(0, 1200), rg: rView.text.slice(0, 1200)},
  }
}

// --- how long an answer stays in context: the model requests after it in its session file, up to a compaction
const sessionCache = new Map()
async function sessionTimeline(file) {
  if (sessionCache.has(file)) return sessionCache.get(file)
  const requests = new Map() // id → {ts, ctx}
  const compactions = []
  if (existsSync(file)) {
    for await (const line of lines(file)) {
      if (line.includes('"compact_boundary"')) {
        try {
          const r = JSON.parse(line)
          if (r.subtype === 'compact_boundary' && r.timestamp) compactions.push(r.timestamp)
        }
        catch {}
        continue
      }
      if (!line.includes('"type":"assistant"')) continue
      // The fields by pattern: an assistant line can hold megabytes of tool input. The record's own fields come after
      // its message, and the usage closes the message: the last occurrence is the record's.
      const last = key => {
        const i = line.lastIndexOf(`"${key}":"`)
        return i < 0 ? null : line.slice(i + key.length + 4, line.indexOf('"', i + key.length + 4))
      }
      const id = last('requestId')
      const ts = last('timestamp')
      if (!id || requests.has(id) || !ts) continue
      const usage = line.slice(Math.max(0, line.lastIndexOf('"usage":{')))
      const num = re => Number(re.exec(usage)?.[1] ?? 0)
      requests.set(id, {ts, ctx: num(/"input_tokens":(\d+)/) + num(/"cache_read_input_tokens":(\d+)/) + num(/"cache_creation_input_tokens":(\d+)/)})
    }
  }
  const t = {requests: [...requests.values()].sort((a, b) => a.ts.localeCompare(b.ts)), compactions: compactions.sort()}
  sessionCache.set(file, t)
  return t
}

async function stayOf(c) {
  const t = await sessionTimeline(c.sessionFile)
  const from = c.tsEnd ?? c.tsStart
  if (!from || !t.requests.length) return null
  const until = t.compactions.find(x => x > from) ?? '￿'
  const after = t.requests.filter(r => r.ts > from && r.ts < until)
  return {requests: after.length, ctx: after[0]?.ctx ?? null, compacted: until !== '￿'}
}

function writeMeta() {
  const heads = Object.fromEntries(Object.entries(REPOS).map(([n, d]) => [n, {dir: d, head: gitHeadOf(d)}]))
  const version = cmd => Bun.spawnSync([cmd, '--version']).stdout.toString().split('\n')[0].trim()
  writeFileSync(META, JSON.stringify({
    at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), calls: opts.calls, repos: heads,
    accioVersion: version(opts.accio), rgVersion: version(opts.rg), seed: Number(opts.seed), perStratum: PER, perRepo: PER_REPO, since: opts.since || null,
    reps: Number(opts.reps), strata: counts,
  }, null, 1))
}

// --- main
// Every stratum's counts from the start: a run stopped early still scales the strata it did not reach.
const counts = Object.fromEntries(picked.map(([k, s]) => [k, {calls: s.calls, byOutcome: s.byOutcome, candidates: s.candidates.size, tried: 0, kept: 0, skips: {}}]))
const t0 = Date.now()
for (const [k, s] of picked) {
  const [repo, kind] = k.split(' ')
  const repoDir = REPOS[repo]
  const st = counts[k]
  for (const c of s.order) {
    if (st.kept >= (PER_REPO[repo] ?? PER)) break
    st.tried++
    if (done.has(c.id)) {
      st.kept++
      continue
    }
    let res
    const tc = performance.now()
    if (process.env.SAVINGS_TRACE) console.error(`> ${k} ${JSON.stringify(c.args.q).slice(0, 60)} ${c.sessionFile}`)
    try {
      res = replay(c, repoDir)
    }
    catch (e) {
      res = {skip: `error: ${String(e).slice(0, 120)}`}
    }
    if (process.env.SAVINGS_TRACE) console.error(`  ${res.skip ?? 'kept'} in ${(performance.now() - tc).toFixed(0)} ms`)
    if (res.skip) {
      const why = res.skip.replace(/:.*/, '')
      st.skips[why] = (st.skips[why] ?? 0) + 1
      continue
    }
    const stay = await stayOf(c)
    const rec = {
      id: c.id, repo, kind, sub: c.sub, q: String(c.args.q ?? '').slice(0, 300), flags: c.args.flags, scope: c.args.scope,
      session: c.session, sidechain: c.sidechain, tsStart: c.tsStart, historyMs: c.selfMs ?? null, historyBytes: c.resultBytes ?? null,
      load: loadavg()[0], ...res, stay,
    }
    appendFileSync(opts.out, JSON.stringify(rec) + '\n')
    st.kept++
    writeMeta()
    console.log(`${k.padEnd(28)} ${JSON.stringify(rec.q).slice(0, 40).padEnd(42)} accio ${String(rec.accio.bytes).padStart(6)} B ${rec.accio.ms.toFixed(0).padStart(5)} ms | rg ${String(rec.rg.bytes).padStart(6)} B ${rec.rg.ms.toFixed(0).padStart(6)} ms${rec.rg.cut ? ' cut' : ''} | +${rec.extra.turns + (rec.read?.turns ?? 0)} turn(s)`)
  }
}

writeMeta()
console.log(`wrote ${opts.out} and ${META}`)
