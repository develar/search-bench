#!/usr/bin/env bun
// Step 15: the self-checks of the FSP × accio data (lib/checks.mjs). Exit 1 with the list of violations; a step whose
// output is missing is reported as not checked, or as a violation under `--require`.
//
// Usage: bun 15-check.mjs [--data data] [--report report] [--require build,runs,structure,coverage,fresh,libs,capabilities,numbers]
import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {readJsonl} from './lib/jsonl.mjs'
import {ACCIO_FSP_PHASES, BUILD_PHASES, checkBuild, checkCoverage, checkFresh, checkMeta, checkNumbers, checkRuns, checkServeEqualsCli, checkStructure, checkSubstitutes, checkVersions} from './lib/checks.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    data: {type: 'string', default: join(HERE, 'data')},
    report: {type: 'string', default: join(HERE, 'report')},
    corpus: {type: 'string'},
    reps: {type: 'string', default: '3'},
    require: {type: 'string', default: ''},
  },
})
const D = f => join(opts.data, f)
const REQUIRED = new Set(opts.require.split(',').filter(Boolean))
const read = f => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null)

const violations = []
const skipped = []
const section = (name, present, fn) => {
  if (!present) {
    if (REQUIRED.has(name)) violations.push(`${name}: the data is missing`)
    else skipped.push(name)
    return
  }
  const v = fn()
  for (const x of v) violations.push(x)
  console.log(`${v.length ? 'FAIL' : 'ok  '} ${name}${v.length ? `: ${v.length}` : ''}`)
}

const build = read(D('build-fsp.json'))
const meta = read(D('run-meta-fsp.json'))
const runs = existsSync(D('runs-fsp.jsonl')) ? await readJsonl(D('runs-fsp.jsonl')) : null
const grades = existsSync(D('grades-fsp.jsonl')) ? await readJsonl(D('grades-fsp.jsonl')) : null
const corpus = await readJsonl(opts.corpus ?? D('corpus.jsonl'))
const structure = read(D('structure-fsp.json'))
const cov = read(D('coverage-fsp.json'))
const fresh = read(D('fresh-fsp.json'))
const libs = read(D('libs-fsp.json'))
const caps = read(D('capabilities-fsp.json'))
const numbers = read(join(opts.report, 'compare-fsp.numbers.json'))

section('build', build, () => checkBuild(build, {required: [...BUILD_PHASES, ...(meta?.tools?.includes('accio-fsp') ? ACCIO_FSP_PHASES : [])]}))
section('runs', runs && meta, () => {
  // The queries of the run: the corpus entries the run has a record of, so a `--max` or `--qid` run checks its own.
  const ran = new Set(runs.map(r => r.qid))
  const tools = meta.tools.filter(t => t !== 'ijproxy')
  return [...checkMeta(meta), ...checkRuns({corpus: corpus.filter(e => ran.has(e.qid)), runs, tools, reps: Number(opts.reps)}), ...(tools.includes('accio-serve') ? checkServeEqualsCli(runs) : [])]
})
section('structure', structure, () => checkStructure(structure))
section('coverage', cov, () => checkCoverage(cov))
section('fresh', fresh, () => checkFresh(fresh))
section('libs', libs, () => libs.probes.filter(p => p.fsp.error).map(p => `libs ${p.name}: FSP error ${p.fsp.error}`))
section('capabilities', caps, () => [...caps.rows.filter(r => !r.missing && !r.parsed).map(r => `capabilities ${r.kind}: the JSON answer did not parse (${r.argv.join(' ')})`), ...checkSubstitutes(caps)])
section('numbers', numbers && build && runs && grades, () => checkNumbers({numbers, build, runs, grades, structure}))
section('versions', true, () => checkVersions([
  {file: 'run-meta-fsp.json', accio: meta?.accioVersion, fsp: meta?.fspVersion},
  {file: 'fresh-fsp.json', accio: fresh?.accioVersion, fsp: fresh?.fspVersion},
  // `accio fsp` is the same binary as the accio arms.
  {file: 'run-meta-fsp.json (accio-fsp)', accio: meta?.fspArms?.['accio-fsp']?.version},
  {file: 'fresh-fsp.json (accio-fsp)', accio: fresh?.accioFspVersion},
  {file: 'libs-fsp.json', accio: libs?.accioVersion},
  {file: 'capabilities-fsp.json', accio: caps?.accioVersion, fsp: caps?.fspVersion},
]))

if (skipped.length) console.log(`not checked (no data): ${skipped.join(', ')}`)
if (violations.length) {
  console.error(`\n${violations.length} violations:`)
  for (const v of violations) console.error(`- ${v}`)
  process.exit(1)
}
console.log('all checks pass')
