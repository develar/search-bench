#!/usr/bin/env bun
// Step 10: the share of the real agent searches (step 1, accio calls in the idea checkouts) that has an FSP request,
// by accio command; for `accio symbol` calls with hits, the file type of the first hit (FSP parses some languages);
// and the calls answered from the libraries of the project (a hit in `@lib/…`), which FSP does not index.
//
// Usage: bun 10-coverage.mjs [--calls data/calls.jsonl] [--out data/coverage-fsp.json]
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {readJsonl} from './lib/jsonl.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    calls: {type: 'string', default: join(HERE, 'data/calls.jsonl')},
    out: {type: 'string', default: join(HERE, 'data/coverage-fsp.json')},
  },
})
const idea = (await readJsonl(opts.calls)).filter(c => c.repo === 'idea' && c.tool === 'accio')
// The languages the symbol index of fsp-server v0.0.18 parses.
const FSP_PARSES = new Set(['kt', 'kts', 'java', 'py', 'ts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'rs', 'go', 'cs', 'php', 'rb', 'cpp', 'cc', 'cxx', 'h', 'hpp', 'c', 'proto'])
const by = {}
const symbolExt = {}
let symbolNoParse = 0
let symbolWithHits = 0
const library = {any: {}, first: {}}
for (const c of idea) {
  if (c.topFiles?.some(f => f.startsWith('@lib/'))) library.any[c.kind] = (library.any[c.kind] ?? 0) + 1
  if (c.topFiles?.[0]?.startsWith('@lib/')) library.first[c.kind] = (library.first[c.kind] ?? 0) + 1
  by[c.kind] = (by[c.kind] ?? 0) + 1
  if (c.kind === 'symbol' && c.topFiles?.length) {
    symbolWithHits++
    const first = c.topFiles[0].split('/').at(-1).split('.').at(-1).toLowerCase()
    symbolExt[first] = (symbolExt[first] ?? 0) + 1
    if (!FSP_PARSES.has(first)) symbolNoParse++
  }
}
const dates = idea.map(c => c.tsStart).sort()
const form = {text: 'textSearch', regex: 'textSearch', file: 'fileSearch', symbol: 'symbolSearch', semantic: 'semanticSearch (BM25 only, no model)'}
const rows = Object.entries(by).sort((a, b) => b[1] - a[1]).map(([kind, calls]) => ({kind, calls, fsp: form[kind] ?? null}))
// A call FSP has a request for is covered, whatever that request answers: semantic search is covered, though FSP ranks
// by BM25 alone; the page counts the same way (both tools have a request). A kind with no request is FSP's gap.
const covered = rows.filter(r => r.fsp).reduce((a, r) => a + r.calls, 0)
const out = {
  from: dates[0], to: dates.at(-1), total: idea.length, sessions: new Set(idea.map(c => c.session)).size, rows, covered,
  library: {...library, anyTotal: Object.values(library.any).reduce((a, b) => a + b, 0), firstTotal: Object.values(library.first).reduce((a, b) => a + b, 0)},
  symbolWithHits, symbolNoParse, symbolExt: Object.entries(symbolExt).sort((a, b) => b[1] - a[1]).slice(0, 15),
}
writeFileSync(opts.out, JSON.stringify(out, null, 1))
console.log(`${out.total} accio calls in ${out.sessions} sessions, ${covered} with an FSP request → ${opts.out}`)
