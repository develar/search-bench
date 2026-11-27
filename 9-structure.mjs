#!/usr/bin/env bun
// Step 9: declarations that live outside source code (registry keys, plugin.xml extension points and actions, Starlark
// functions and Bazel targets): what `accio symbol` answers, what FSP's symbolSearch answers, and what a literal FSP
// textSearch leaves the agent to read through. The truth is the declaration line, found by a pattern per kind over the
// files the text search returns.
//
// Usage: BENCH_REPO=<worktree> bun 9-structure.mjs --fsp <fsp-server> --fsp-data <dir>
// Output: data/structure-fsp.json
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {LspStdio} from './lib/lsp-stdio.mjs'
import {REPO} from './lib/universe.mjs'
import {escapeRegex} from './lib/query.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    fsp: {type: 'string'},
    'fsp-data': {type: 'string'},
    accio: {type: 'string', default: 'accio'},
    reps: {type: 'string', default: '3'},
    out: {type: 'string', default: join(HERE, 'data/structure-fsp.json')},
  },
})
const REPS = Number(opts.reps)

// kind → the declaration pattern of a name, and the literal text searches an agent without a declaration index runs.
const short = n => n.replace(/^com\.intellij\./, '')
const label = n => /^\/\/([^:]+):(.+)$/.exec(n)
const DECL = {
  'registry key': n => new RegExp(`^${escapeRegex(n)}\\s*=`),
  'extension point': n => new RegExp(`<extensionPoint\\b[^>]*\\b(?:qualifiedName="${escapeRegex(n)}"|name="${escapeRegex(short(n))}")`),
  // An action is declared with its class; a keymap entry `<action id="X">` has none.
  action: n => new RegExp(`<action\\b(?=[^>]*\\bid="${escapeRegex(n)}")(?=[^>]*\\bclass=)`),
  'Starlark function': n => new RegExp(`^\\s*def\\s+${escapeRegex(n)}\\s*\\(`),
  'Bazel target': n => new RegExp(`\\bname\\s*=\\s*"${escapeRegex(label(n)[2])}"`),
}
const TEXT = {
  'extension point': n => [n, `name="${short(n)}"`],
  'Bazel target': n => [`name = "${label(n)[2]}"`],
}
// For a Bazel target the declaration must also be in the package's BUILD file.
const IN_FILE = {'Bazel target': n => f => f === `${label(n)[1]}/BUILD.bazel` || f === `${label(n)[1]}/BUILD`}
const PROBES = [
  ['registry key', 'ide.recent.files.tool.window.sort.by.mnemonics', 'sample'],
  ['registry key', 'undo.globalUndoLimit', 'sample'],
  ['registry key', 'actionSystem.playback.typecommand.delay', 'sample'],
  ['registry key', 'ide.highlighting.mode.essential', 'sample'],
  ['extension point', 'com.intellij.fileType', 'sample'],
  ['extension point', 'com.intellij.completion.contributor', 'sample'],
  ['extension point', 'com.intellij.postStartupActivity', 'sample'],
  ['action', 'EditorCopy', 'sample'],
  ['action', 'GotoFile', 'sample'],
  ['action', 'ReformatCode', 'sample'],
  ['Starlark function', '_modular_loader', 'agent session'],
  ['Starlark function', '_plugin_components', 'agent session'],
  ['Starlark function', 'dev_launch_dependencies_test_suite', 'sample'],
  ['Starlark function', '_archive_labels', 'sample'],
  ['Bazel target', '//ruby/core:core', 'sample'],
  ['Bazel target', '//webcore/impl:impl', 'sample'],
]

const fsp = new LspStdio({command: [opts.fsp], cwd: REPO, env: {FSP_DATA_DIR: opts['fsp-data']}})
await fsp.initialize({searchFolders: [{uri: 'file://' + REPO, name: 'repo'}]})
for (;;) {
  const f = (await fsp.request('workspace/indexStatus', null, 60000)).result?.folders?.[0]
  if (f?.state === 'ready' && (!f.symbolIndex || f.symbolIndex.state === 'ready')) break
  await Bun.sleep(500)
}
const rel = uri => decodeURIComponent(uri.replace('file://', '')).slice(REPO.length + 1)
const med = v => v.sort((a, b) => a - b)[Math.floor(v.length / 2)]

function accio(argv) {
  const t0 = performance.now()
  const p = Bun.spawnSync([opts.accio, ...argv, '--format', 'json'], {cwd: REPO, env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}})
  const ms = performance.now() - t0
  let data = null
  try {
    data = JSON.parse(p.stdout.toString())
  }
  catch {}
  const obj = Array.isArray(data) ? data[0] : data
  return {ms, hits: (obj?.hits ?? []).map(h => ({file: h.file, line: h.line, kind: h.kind, name: h.name}))}
}

const results = []
for (const [kind, name, origin] of PROBES) {
  // Truth: every declaration line among the literal matches (case-sensitive, limit 5000 per query).
  const textQueries = (TEXT[kind] ?? (n => [n]))(name)
  const lines = []
  for (const q of textQueries) {
    const text = await fsp.request('workspace/textSearch', {query: q, isCaseSensitive: true, maxResults: 5000}, 120000)
    for (const f of text.result?.results ?? []) for (const m of f.matches) lines.push({file: rel(f.uri), line: m.range.start.line + 1, text: m.lines.find(l => l.isMatch)?.text ?? ''})
  }
  const decl = DECL[kind](name)
  const inFile = IN_FILE[kind]?.(name) ?? (() => true)
  const truth = [...new Set(lines.filter(l => decl.test(l.text) && inFile(l.file)).map(l => `${l.file}:${l.line}`))]
  const isTrue = h => h && truth.some(t => t === `${h.file}:${h.line}` || (t.startsWith(h.file + ':') && Math.abs(Number(t.split(':').at(-1)) - h.line) <= 2))
  const time = async fn => {
    const v = []
    let last
    for (let i = 0; i <= REPS; i++) {
      last = await fn()
      if (i > 0) v.push(last.ms)
    }
    return {...last, ms: med(v)}
  }
  const a = await time(async () => accio(['symbol', name, '--limit', '20']))
  const s = await time(async () => {
    const r = await fsp.request('workspace/symbolSearch', {query: name, matchMode: 'exact', maxResults: 20}, 60000)
    return {ms: r.ms, error: r.error?.message, hits: (r.result?.results ?? []).map(x => ({file: rel(x.uri), line: (x.selectionRange ?? x.range).start.line + 1, kind: x.kind}))}
  })
  const t = await time(async () => {
    let msSum = 0
    let files = 0
    let matches = 0
    for (const q of textQueries) {
      const r = await fsp.request('workspace/textSearch', {query: q, isCaseSensitive: true, maxResults: 5000}, 120000)
      msSum += r.ms
      files += r.result?.results?.length ?? 0
      matches += (r.result?.results ?? []).reduce((n, f) => n + f.matches.length, 0)
    }
    return {ms: msSum, files, matches}
  })
  const rec = {
    kind, name, origin, textQueries, truth,
    accio: {ms: a.ms, hits: a.hits.length, top1: isTrue(a.hits[0]), found: a.hits.some(isTrue), first: a.hits[0]},
    fspSymbol: {ms: s.ms, hits: s.hits.length, top1: isTrue(s.hits[0]), found: s.hits.some(isTrue), first: s.hits[0], error: s.error},
    fspText: {ms: t.ms, files: t.files, matches: t.matches, rank: lines.findIndex(l => truth.includes(`${l.file}:${l.line}`)) + 1 || null},
  }
  results.push(rec)
  console.log(`${kind.padEnd(18)} ${name.padEnd(48)} truth ${truth.length}  accio ${rec.accio.top1 ? 'top1' : rec.accio.found ? 'found' : 'miss'} ${rec.accio.ms.toFixed(0)} ms  fsp symbol ${rec.fspSymbol.top1 ? 'top1' : rec.fspSymbol.found ? 'found' : 'miss'} ${rec.fspSymbol.ms.toFixed(1)} ms  fsp text ${rec.fspText.matches} lines in ${rec.fspText.files} files ${rec.fspText.ms.toFixed(0)} ms`)
}
await fsp.shutdown()
writeFileSync(opts.out, JSON.stringify(results, null, 2))
