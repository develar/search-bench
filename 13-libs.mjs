#!/usr/bin/env bun
// Step 13: declarations that live in the libraries of the project, not in the checkout. accio indexes the sources
// and class files of the libraries the build uses (a hit in `@lib/…`); FSP indexes the search folders only. Each probe
// asks `accio symbol` and FSP's symbolSearch (and a literal textSearch of the simple name) for the same name.
//
// The probes: the names of the agent calls (step 1) whose first accio hit was in a library, most asked first, then
// `--names`. A library hit counts only when it names the asked declaration (`libHitNames`): a hit in `@lib/` of
// another declaration is a wrong answer, not a found one. Usage: BENCH_REPO=<worktree> ACCIO_HOME=<home> bun 13-libs.mjs --fsp <fsp-server> --fsp-data <dir>
//   [--n 8] [--names kotlinx.coroutines.CoroutineScope,...] [--out data/libs-fsp.json]
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {LspStdio} from './lib/lsp-stdio.mjs'
import {readJsonl} from './lib/jsonl.mjs'
import {REPO} from './lib/universe.mjs'
import {fspReady} from './lib/proc.mjs'
import {libHitNames} from './lib/query.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    fsp: {type: 'string'},
    'fsp-data': {type: 'string'},
    accio: {type: 'string', default: 'accio'},
    calls: {type: 'string', default: join(HERE, 'data/calls.jsonl')},
    n: {type: 'string', default: '8'},
    names: {type: 'string', default: 'kotlinx.coroutines.CoroutineScope,kotlinx.coroutines.flow.StateFlow,com.google.common.collect.ImmutableList,it.unimi.dsi.fastutil.ints.IntArrayList'},
    reps: {type: 'string', default: '3'},
    out: {type: 'string', default: join(HERE, 'data/libs-fsp.json')},
  },
})
if (!opts.fsp || !opts['fsp-data']) throw new Error('--fsp <fsp-server> and --fsp-data <dir> are required')
const ENV = {...process.env, GIT_OPTIONAL_LOCKS: '0'}
delete ENV.ACCIO_IDE

const asked = new Map()
for (const c of await readJsonl(opts.calls)) {
  if (c.repo !== 'idea' || c.tool !== 'accio' || c.kind !== 'symbol' || !c.topFiles?.[0]?.startsWith('@lib/')) continue
  const q = c.args?.q
  if (q) asked.set(q, (asked.get(q) ?? 0) + 1)
}
const fromSessions = [...asked].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, Number(opts.n)).map(([name, calls]) => ({name, calls, source: 'agent session'}))
const probes = [...fromSessions, ...opts.names.split(',').filter(Boolean).filter(n => !asked.has(n)).map(name => ({name, calls: 0, source: 'sample'}))]

const fsp = new LspStdio({command: [opts.fsp], cwd: REPO, env: {FSP_DATA_DIR: opts['fsp-data']}})
await fsp.initialize({searchFolders: [{uri: 'file://' + REPO, name: 'repo'}]})
await fspReady(fsp)
const med = v => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]
const rel = u => decodeURIComponent(u.replace(/^file:\/\//, '')).slice(REPO.length + 1)
// The simple name FSP's symbolSearch matches: the last segment of a qualified name (`a.b.C` → `C`, `C.m` → `m`).
const simple = n => n.split('.').at(-1)

const rows = []
for (const p of probes) {
  const ms = []
  let data = null
  for (let i = 0; i < Number(opts.reps); i++) {
    const t0 = performance.now()
    const out = Bun.spawnSync([opts.accio, 'symbol', p.name, '--format', 'json', '--limit', '10'], {cwd: REPO, env: ENV}).stdout.toString()
    ms.push(performance.now() - t0)
    try {
      data = JSON.parse(out)
    }
    catch {
      data = null
    }
  }
  const obj = Array.isArray(data) ? data[0] : data
  const hits = obj?.hits ?? []
  const inLibs = hits.filter(h => h.file?.startsWith('@lib/'))
  const libHits = inLibs.filter(h => libHitNames(h, p.name))
  const sym = await fsp.request('workspace/symbolSearch', {query: simple(p.name), matchMode: 'exact', isCaseSensitive: true, maxResults: 50}, 120_000)
  const text = await fsp.request('workspace/textSearch', {query: simple(p.name), isRegExp: false, isCaseSensitive: true, maxResults: 200}, 120_000)
  const symFiles = (sym.result?.results ?? []).map(r => rel(r.uri))
  const textFiles = [...new Set((text.result?.results ?? []).map(r => rel(r.uri)))]
  rows.push({
    ...p,
    accio: {ms: med(ms), tier: obj?.tier ?? null, quality: obj?.quality ?? null, hits: hits.length, libHits: libHits.length, libHitsOther: inLibs.length - libHits.length,
      first: libHits[0] ? {file: libHits[0].file, line: libHits[0].line, archive: libHits[0].archive, fqn: libHits[0].fqn} : null},
    fsp: {symbolMs: sym.ms, symbolHits: symFiles.length, symbolFiles: symFiles.slice(0, 5), textMs: text.ms, textFiles: textFiles.length, textCut: !!text.result?.limitHit, error: sym.error?.message ?? text.error?.message ?? null},
  })
  const r = rows.at(-1)
  console.log(`${p.name.padEnd(60)} accio ${r.accio.libHits ? `${r.accio.first.file}:${r.accio.first.line}` : r.accio.libHitsOther ? `${r.accio.libHitsOther} library hits of other names` : `no library hit (${r.accio.tier})`} ${r.accio.ms.toFixed(0)} ms; FSP symbol ${r.fsp.symbolHits} in the checkout, text ${r.fsp.textFiles} files`)
}
await fsp.shutdown()
const out = {at: new Date().toISOString(), repo: REPO, accioVersion: Bun.spawnSync([opts.accio, '--version']).stdout.toString().trim(), probes: rows}
writeFileSync(opts.out, JSON.stringify(out, null, 1))
console.log(`→ ${opts.out}`)
