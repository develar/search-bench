#!/usr/bin/env bun
// Step 14: what accio answers that FSP has no request for, on real questions of the agents. For each command the step
// takes the newest agent calls (step 1) that answered, runs them on the checkout and keeps the first that still has
// hits: the time, the quality and completeness of the answer, the hits, the bytes, and the head of the text answer.
// Then the commands no agent call names: `unused` over the directory of a references hit, `modules` of that
// directory, `diff` of the last commit, and a `symbol` answered from an older revision (`--ref`).
//
// Usage: BENCH_REPO=<worktree> ACCIO_HOME=<home> bun 14-capabilities.mjs [--per-kind 1] [--out data/capabilities-fsp.json]
import {writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {parseArgs} from 'node:util'
import {readJsonl} from './lib/jsonl.mjs'
import {REPO} from './lib/universe.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    accio: {type: 'string', default: 'accio'},
    calls: {type: 'string', default: join(HERE, 'data/calls.jsonl')},
    'per-kind': {type: 'string', default: '1'},
    tries: {type: 'string', default: '10'},
    reps: {type: 'string', default: '3'},
    ref: {type: 'string', default: 'HEAD~1000'},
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

const out = {at: new Date().toISOString(), repo: REPO, accioVersion: Bun.spawnSync([opts.accio, '--version']).stdout.toString().trim(), rows}
writeFileSync(opts.out, JSON.stringify(out, null, 1))
console.log(`→ ${opts.out}`)
