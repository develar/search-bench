#!/usr/bin/env bun
// Step 11: two facts about accio the FSP report states beside its numbers: the start cost of the accio process (every
// accio search time includes it; FSP answers inside a running server) and the number of libraries its index covers.
//
// Usage: BENCH_REPO=<worktree> ACCIO_HOME=<the home of step 7> bun 11-accio-facts.mjs [--reps 21]
// Output: data/accio-floor-fsp.json, data/accio-libs-fsp.json
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {REPO} from './lib/universe.mjs'

const HERE = import.meta.dir
const {values: opts} = parseArgs({
  options: {
    accio: {type: 'string', default: 'accio'},
    reps: {type: 'string', default: '21'},
    floor: {type: 'string', default: join(HERE, 'data/accio-floor-fsp.json')},
    libs: {type: 'string', default: join(HERE, 'data/accio-libs-fsp.json')},
  },
})
const env = {...process.env, GIT_OPTIONAL_LOCKS: '0'}
const ms = []
for (let i = 0; i < Number(opts.reps); i++) {
  const t0 = performance.now()
  Bun.spawnSync([opts.accio, '--version'], {cwd: REPO, env})
  ms.push(performance.now() - t0)
}
ms.sort((a, b) => a - b)
const floor = {p50: ms[Math.floor(ms.length / 2)], min: ms[0], max: ms.at(-1), n: ms.length, cmd: 'accio --version', at: new Date().toISOString()}
writeFileSync(opts.floor, JSON.stringify(floor))

const parsed = JSON.parse(Bun.spawnSync([opts.accio, 'stats', '--no-build', '--format', 'json'], {cwd: REPO, env}).stdout.toString())
const stats = Array.isArray(parsed) ? parsed[0] : parsed
const libraries = stats.libraries?.indexed?.length
if (typeof libraries !== 'number') throw new Error('accio stats --format json has no libraries.indexed')
writeFileSync(opts.libs, JSON.stringify({libraries, source: `accio stats --no-build --format json, libraries.indexed.length, ${floor.at.slice(0, 10)}`}))
console.log(`accio --version p50 ${floor.p50.toFixed(1)} ms; ${libraries} libraries`)
