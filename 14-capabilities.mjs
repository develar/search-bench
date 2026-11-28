#!/usr/bin/env bun
// Step 14: what accio answers that FSP has no request for, on real questions of the agents. For each command the step
// takes the newest agent calls (step 1) that answered, runs them on the checkout and keeps the first that still has
// hits: the time, the quality and completeness of the answer, the hits, the bytes, and the head of the text answer.
// Then the commands no agent call names: `unused` over the directory of a references hit, `modules` of that
// directory, `diff` of the last commit, and a `symbol` answered from an older revision (`--ref`).
//
// With `--fsp`, also what the agent does with FSP instead (`substitutes`, lib/substitute.mjs): for a seeded sample of the
// agents' `references` and `implementations` calls, accio's answer against FSP's text search for the name as a word,
// the lines the agent would read and the files of accio's answer that the text does not hold.
//
// Usage: BENCH_REPO=<worktree> ACCIO_HOME=<home> bun 14-capabilities.mjs [--per-kind 1] [--fsp <fsp-server> --fsp-data <dir>]
//          [--substitutes references:30,implementations:10] [--out data/capabilities-fsp.json]
import {writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {parseArgs} from 'node:util'
import {readJsonl} from './lib/jsonl.mjs'
import {REPO} from './lib/universe.mjs'
import {LspStdio} from './lib/lsp-stdio.mjs'
import {fspReady} from './lib/proc.mjs'
import {rng, sample} from './lib/stats.mjs'
import {substituteRequest, substituteScore} from './lib/substitute.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    accio: {type: 'string', default: 'accio'},
    calls: {type: 'string', default: join(HERE, 'data/calls.jsonl')},
    'per-kind': {type: 'string', default: '1'},
    tries: {type: 'string', default: '10'},
    reps: {type: 'string', default: '3'},
    ref: {type: 'string', default: 'HEAD~1000'},
    fsp: {type: 'string'},
    'fsp-data': {type: 'string'},
    substitutes: {type: 'string', default: 'references:30,implementations:10'},
    seed: {type: 'string', default: '7'},
    'text-max': {type: 'string', default: '5000'},
    out: {type: 'string', default: join(HERE, 'data/capabilities-fsp.json')},
  },
})
const ENV = {...process.env, GIT_OPTIONAL_LOCKS: '0'}
delete ENV.ACCIO_IDE
const PER = Number(opts['per-kind'])

// What each command answers, in the words of an agent's question.
const ASKS = {
  references: 'Who uses this name?',
  implementations: 'Who implements or extends this type?',
  trace: 'Who calls it, what does it call?',
  impact: 'What may break if this changes?',
  tests: 'Which tests reach this?',
  context: 'What must I read to make this change?',
  unused: 'What in this directory does nothing use?',
  modules: 'Which modules, plugins and Bazel targets declare this directory?',
  diff: 'Which changed lines need nobody read?',
  ref: 'Where was it declared in an older revision, without a checkout?',
}

function run(argv) {
  const ms = []
  let out = ''
  for (let i = 0; i < Number(opts.reps); i++) {
    const t0 = performance.now()
    out = Bun.spawnSync([opts.accio, ...argv, '--format', 'json'], {cwd: REPO, env: ENV}).stdout.toString()
    ms.push(performance.now() - t0)
  }
  let data = null
  try {
    data = JSON.parse(out)
  }
  catch {}
  const text = Bun.spawnSync([opts.accio, ...argv], {cwd: REPO, env: ENV}).stdout.toString()
  const obj = Array.isArray(data) ? data[0] : data
  // The size of an answer: its hits, the tests of `tests`, the modules of `modules`, the files of `diff`, the nodes of
  // the call tree of `trace`.
  const list = obj?.hits ?? obj?.tests ?? obj?.modules ?? obj?.files ?? obj?.records ?? obj?.declarations ?? null
  const hits = Array.isArray(list) ? list.length : obj?.node_count ?? null
  return {
    argv, ms: ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)], bytes: Buffer.byteLength(text),
    quality: obj?.quality ?? null, complete: obj?.complete ?? null, hits, total: obj?.total ?? null,
    note: obj?.note ?? null, head: text.split('\n').slice(0, 24).join('\n'), parsed: data != null,
  }
}

// The argv of a recorded call: its command, query and scope, its flags except the output and limit ones.
function argvOf(c) {
  const argv = [c.sub, c.args.q]
  for (const s of c.args.scope ?? []) argv.push('--scope', s)
  for (const [f, v] of Object.entries(c.args.flags ?? {})) {
    if (['--format', '--limit', '--plain'].includes(f)) continue
    if (v === true) argv.push(f)
    else argv.push(f, String(v))
  }
  return [...argv, '--limit', '20']
}

const calls = (await readJsonl(opts.calls)).filter(c => c.repo === 'idea' && c.tool === 'accio' && c.args?.q)
const rows = []
let refHit = null
let refName = null
for (const kind of ['references', 'implementations', 'trace', 'impact', 'tests', 'context']) {
  const seen = new Set()
  const cands = calls.filter(c => c.kind === kind && c.outcome !== 'error' && (kind !== 'context' || c.args.q.length > 15))
    .sort((a, b) => (b.tsStart ?? '').localeCompare(a.tsStart ?? ''))
    .filter(c => !seen.has(c.args.q) && seen.add(c.args.q))
    .slice(0, Number(opts.tries))
  let kept = 0
  for (const c of cands) {
    const r = run(argvOf(c))
    if (!r.hits) continue
    rows.push({kind, asks: ASKS[kind], fromSession: c.session, q: c.args.q, ...r})
    console.log(`${kind.padEnd(16)} ${JSON.stringify(c.args.q).slice(0, 50).padEnd(52)} ${r.ms.toFixed(0)} ms, ${r.hits} hits, ${r.quality ?? '–'}${r.complete === false ? ', partial' : ''}`)
    if (kind === 'references' && !refHit) {
      const obj = JSON.parse(Bun.spawnSync([opts.accio, ...r.argv, '--format', 'json'], {cwd: REPO, env: ENV}).stdout.toString())
      refHit = (Array.isArray(obj) ? obj[0] : obj)?.hits?.find(h => h.file && !h.file.startsWith('@lib/'))
      refName = c.args.q
    }
    if (++kept >= PER) break
  }
  if (!kept) rows.push({kind, asks: ASKS[kind], missing: `none of ${cands.length} recent agent calls still has hits`})
}

// The commands no agent call names, on a place the agents asked about.
if (refHit) {
  const dir = dirname(refHit.file) + '/'
  for (const [kind, argv] of [['unused', ['unused', '--scope', dir, '--limit', '20']], ['modules', ['modules', '--paths', dir]], ['diff', ['diff', '--base', 'HEAD~1']]]) {
    const r = run(argv)
    rows.push({kind, asks: ASKS[kind], q: argv.slice(1).join(' '), ...r})
    console.log(`${kind.padEnd(16)} ${argv.slice(1).join(' ').slice(0, 50).padEnd(52)} ${r.ms.toFixed(0)} ms, ${r.hits ?? '–'} hits, ${r.bytes} bytes`)
  }
  const sym = refName
  if (sym) {
    const r = run(['--ref', opts.ref, 'symbol', sym, '--limit', '5'])
    rows.push({kind: 'ref', asks: ASKS.ref, q: `--ref ${opts.ref} symbol ${sym}`, ...r})
    console.log(`${'ref'.padEnd(16)} ${`--ref ${opts.ref} symbol ${sym}`.slice(0, 50).padEnd(52)} ${r.ms.toFixed(0)} ms, ${r.hits ?? '–'} hits`)
  }
}

// --- the substitute with FSP: a text search for the name, on a seeded sample of the agents' calls
const substitutes = []
let substituteMeta = null
if (opts.fsp) {
  if (!opts['fsp-data']) throw new Error('--fsp needs --fsp-data')
  const fsp = new LspStdio({command: [opts.fsp], cwd: REPO, env: {FSP_DATA_DIR: opts['fsp-data']}})
  await fsp.initialize({searchFolders: [{uri: 'file://' + REPO, name: 'repo'}]})
  await fspReady(fsp)
  const rel = u => decodeURIComponent(u.replace(/^file:\/\//, '')).slice(REPO.length + 1)
  const med = v => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]
  const TEXT_MAX = Number(opts['text-max'])
  // Flags that change what accio answers have no counterpart in one text search: such calls stay out, and are counted.
  const KEEP = new Set(['--limit', '--format', '--plain', '--files'])
  const rand = rng(Number(opts.seed))
  substituteMeta = {seed: Number(opts.seed), textMax: TEXT_MAX, kinds: {}}
  for (const spec of opts.substitutes.split(',').filter(Boolean)) {
    const [kind, n] = spec.split(':')
    const all = calls.filter(c => c.kind === kind)
    const plain = all.filter(c => Object.keys(c.args.flags ?? {}).every(f => KEEP.has(f)))
    const seen = new Set()
    const distinct = plain.filter(c => {
      const k = c.args.q + '\0' + (c.args.scope ?? []).join('\0')
      return !seen.has(k) && seen.add(k)
    })
    const meta = substituteMeta.kinds[kind] = {calls: all.length, withOtherFlags: all.length - plain.length, distinct: distinct.length, asked: 0, noLongerAnswered: 0, noForm: 0}
    for (const c of sample(distinct, distinct.length, rand)) {
      if (meta.asked >= Number(n)) break
      const req = substituteRequest(c.args.q, c.args.scope, REPO, TEXT_MAX)
      if (req.unsupported) {
        meta.noForm++
        continue
      }
      const argv = [kind, c.args.q, ...(c.args.scope ?? []).flatMap(s => ['--scope', s]), '--limit', '500', '--format', 'json']
      const ams = []
      let data = null
      for (let i = 0; i <= Number(opts.reps); i++) {
        const t0 = performance.now()
        const out = Bun.spawnSync([opts.accio, ...argv], {cwd: REPO, env: ENV}).stdout.toString()
        if (i > 0) ams.push(performance.now() - t0)
        try {
          data = JSON.parse(out)
        }
        catch {
          data = null
        }
      }
      const obj = Array.isArray(data) ? data[0] : data
      const hits = obj?.hits ?? []
      // A name that left the checkout since the call proves nothing about the substitute.
      if (!hits.length) {
        meta.noLongerAnswered++
        continue
      }
      meta.asked++
      const fms = []
      let res = null
      for (let i = 0; i <= Number(opts.reps); i++) {
        const r = await fsp.request(req.method, req.params, 120_000)
        if (i > 0) fms.push(r.ms)
        res = r
      }
      const results = res.result?.results ?? []
      const score = substituteScore(hits, results, rel)
      substitutes.push({
        kind, q: c.args.q, scopes: c.args.scope ?? [], fromSession: c.session, request: req.params,
        accio: {ms: med(ams), quality: obj?.quality ?? null, complete: obj?.complete ?? null, total: obj?.total ?? null},
        text: {ms: med(fms), cut: !!res.result?.limitHit, bytes: Buffer.byteLength(JSON.stringify(res.result ?? null)), error: res.error?.message ?? null},
        ...score,
      })
      const r = substitutes.at(-1)
      console.log(`substitute ${kind.padEnd(16)} ${JSON.stringify(c.args.q).slice(0, 44).padEnd(46)} accio ${r.accioUses} uses in ${r.accioFiles} files; text ${r.textLines}${r.text.cut ? '+' : ''} lines in ${r.textFiles} files, holds ${r.fileRecall == null ? '–' : Math.round(100 * r.fileRecall) + '%'} of accio's files`)
    }
  }
  await fsp.shutdown()
}

const out = {at: new Date().toISOString(), repo: REPO, accioVersion: Bun.spawnSync([opts.accio, '--version']).stdout.toString().trim(), rows, substitutes, substituteMeta,
  fspVersion: opts.fsp ? Bun.spawnSync([opts.fsp, '--version']).stdout.toString().trim() : undefined}
writeFileSync(opts.out, JSON.stringify(out, null, 1))
console.log(`→ ${opts.out}`)
