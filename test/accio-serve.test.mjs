import {expect, test} from 'bun:test'
import {join} from 'node:path'
import {AccioServe, serveRequest} from '../lib/accio-serve.mjs'

test('a CLI call becomes a serve request: flags by clap id, positional values by method', () => {
  expect(serveRequest(['locate', 'a|b', '--mode', 'regex', '--scope', 'x/**', '--scope', '!y/**', '--limit', '50'])).toEqual({method: 'locate', params: {mode: 'regex', scope: ['x/**', '!y/**'], limit: '50', queries: ['a|b']}})
  expect(serveRequest(['symbol', 'A', 'B.c', '--source-lines', '--no-tests'])).toEqual({method: 'symbol', params: {source_lines: true, no_tests: true, names: ['A', 'B.c']}})
  expect(serveRequest(['files', '**/X*', '--limit=20'])).toEqual({method: 'files', params: {limit: '20', patterns: ['**/X*']}})
  expect(serveRequest(['context', 'how does', 'X work', '--limit', '15'])).toEqual({method: 'context', params: {limit: '15', query: 'how does X work'}})
  expect(serveRequest(['locate', '--', '--history'])).toEqual({method: 'locate', params: {queries: ['--history']}})
})

test('the output flags are dropped: serve answers with the JSON of the command', () => {
  expect(serveRequest(['symbol', 'A', '--format', 'json']).params).toEqual({names: ['A']})
})

test('a command that is no serve method is unsupported', () => {
  expect(serveRequest(['index']).unsupported).toBeTruthy()
  expect(serveRequest(['locate', 'x', '--scope']).unsupported).toBeTruthy()
})

test('the client matches answers to requests, skips chunks and events, and cancels on a timeout', async () => {
  // The fake stands in for the binary: the client runs `<accio> serve`.
  const fake = new AccioServe({accio: join(import.meta.dir, 'fixtures/run-fake-serve.sh'), cwd: import.meta.dir})
  const init = await fake.init()
  expect(init.index.state).toBe('ready')
  const [a, b] = await Promise.all([fake.request('symbol', {names: ['A']}), fake.request('files', {patterns: ['B']})])
  expect(JSON.parse(a.result.answer[0].hits[0].name)).toEqual({names: ['A']})
  expect(JSON.parse(b.result.answer[0].hits[0].name)).toEqual({patterns: ['B']})
  expect(a.chunks).toEqual([{files: ['a']}])
  expect(fake.events.length).toBeGreaterThan(0)
  await expect(fake.request('slow', {}, 100)).rejects.toMatchObject({timeout: true})
  await fake.close()
})
