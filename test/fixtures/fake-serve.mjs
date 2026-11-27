// A stand-in for `accio serve` in the tests: answers `init`, echoes the params of a query as one hit, sends a chunk
// and an event, and answers `slow` only after a cancel arrives (as a cancelled error).
import {createInterface} from 'node:readline'
const out = f => process.stdout.write(JSON.stringify(f) + '\n')
const slow = new Map()
for await (const line of createInterface({input: process.stdin})) {
  const {id, method, params} = JSON.parse(line)
  if (method === 'init') out({id, result: {level: 1, index: {state: 'ready'}}})
  else if (method === 'cancel') {
    if (slow.has(params.id)) out({id: params.id, error: {code: 'cancelled', message: 'cancelled'}})
    out({id, result: {}})
  }
  else if (method === 'slow') slow.set(id, true)
  else {
    out({event: 'tick'})
    out({id, chunk: {files: ['a']}})
    out({id, result: {answer: [{complete: true, quality: 'exact', hits: [{file: 'src/A.kt', line: 3, name: JSON.stringify(params)}]}], notes: []}})
  }
}
