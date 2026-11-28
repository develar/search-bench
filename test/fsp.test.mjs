import {expect, test} from 'bun:test'
import {fspOutcome, fspRequest, fspScopes} from '../lib/fsp.mjs'

const ROOT = '/r'

test('plain directory scopes become dirs, others includes, negatives excludes', () => {
  expect(fspScopes(['a/b/**', 'c/**'], ROOT)).toEqual({dirs: ['file:///r/a/b', 'file:///r/c'], includes: [], excludes: []})
  expect(fspScopes(['a/**/*.kt'], ROOT)).toEqual({dirs: [], includes: ['a/**/*.kt'], excludes: []})
  expect(fspScopes(['a/**', 'x/File.kt'], ROOT)).toEqual({dirs: [], includes: ['a/**', 'x/File.kt'], excludes: []})
  expect(fspScopes(['!.idea/shelf/**'], ROOT)).toEqual({dirs: [], includes: [], excludes: ['.idea/shelf/**']})
})

test('text keeps the case rule of the entry', () => {
  const r = fspRequest({kind: 'text', q: 'runtimekind', caseRule: 'insensitive', scopes: ['plugins/x/**'], limit: 50}, ROOT, 50)
  expect(r.method).toBe('workspace/textSearch')
  expect(r.params).toEqual({query: 'runtimekind', isRegExp: false, isCaseSensitive: false, maxResults: 50, dirs: ['file:///r/plugins/x']})
})

test('a leading (?i) moves into isCaseSensitive, other flags stay', () => {
  const a = fspRequest({kind: 'regex', q: '(?i)foo|bar', caseRule: 'sensitive', scopes: []}, ROOT, 10)
  expect(a.params.query).toBe('foo|bar')
  expect(a.params.isCaseSensitive).toBe(false)
  const b = fspRequest({kind: 'regex', q: '(?-i)Foo', caseRule: 'insensitive', scopes: []}, ROOT, 10)
  expect(b.params).toMatchObject({query: 'Foo', isCaseSensitive: true, isRegExp: true})
  const c = fspRequest({kind: 'regex', q: '(?is)a.b', caseRule: 'sensitive', scopes: []}, ROOT, 10)
  expect(c.params).toMatchObject({query: '(?s)a.b', isCaseSensitive: false})
})

test('file glob with include scopes has no FSP form', () => {
  const r = fspRequest({kind: 'file', mode: 'glob', q: '**/*Agent*.kt', scopes: ['a/**/*.kt'], limit: 100}, ROOT, 100)
  expect(r.unsupported).toBeTruthy()
  const d = fspRequest({kind: 'file', mode: 'glob', q: '**/*Agent*.kt', scopes: ['a/**'], limit: 100, ijproxy: {args: {q: '**/*Agent*.kt'}}}, ROOT, 100)
  expect(d.params).toMatchObject({includes: ['**/*Agent*.kt'], dirs: ['file:///r/a'], maxResults: 100})
})

test('a bare glob of accio means the file name anywhere', () => {
  const r = fspRequest({kind: 'file', mode: 'glob', origin: 'accio', q: 'Foo*', scopes: [], ijproxy: {args: {q: '**/Foo*'}}}, ROOT, 50)
  expect(r.params.includes).toEqual(['**/Foo*'])
})

test('file substring uses the glob of the IDE form', () => {
  const r = fspRequest({kind: 'file', mode: 'substring', q: 'x.md', scopes: [], ijproxy: {args: {q: '**/*[Xx].[Mm][Dd]*'}}}, ROOT, 50)
  expect(r.params.includes).toEqual(['**/*[Xx].[Mm][Dd]*'])
})

test('symbol with a file scope has no FSP form', () => {
  expect(fspRequest({kind: 'symbol', q: 'fill', scopes: ['crates/lp/src/host_slots.rs']}, ROOT, 20).unsupported).toBeTruthy()
  expect(fspRequest({kind: 'symbol', q: 'Foo', scopes: ['a/**']}, ROOT, 20).params).toMatchObject({query: 'Foo', dirs: ['file:///r/a']})
})

test('references have no FSP form', () => {
  expect(fspRequest({kind: 'references', q: 'x', scopes: []}, ROOT, 5).unsupported).toBeTruthy()
})

test('answers: lines are 1-based, limitHit is a cut, paths are folder-relative', () => {
  const req = {method: 'workspace/textSearch'}
  const r = fspOutcome(req, {result: {results: [{uri: 'file:///r/a/B.kt', matches: [{range: {start: {line: 0}, end: {line: 0}}, lines: []}]}], limitHit: true, completeness: 'indexed'}}, [ROOT])
  expect(r.hits).toEqual([{file: 'a/B.kt', line: 1, endLine: 1}])
  expect(r.outcome).toBe('cut')
  expect(r.complete).toBe(false)
  const sym = fspOutcome({method: 'workspace/symbolSearch'}, {result: {results: [
    {name: 'f', kind: 'function', uri: 'file:///r/a/B.kt', range: {start: {line: 9}, end: {line: 20}}, selectionRange: {start: {line: 10}}},
    {name: 'f', kind: 'function', uri: 'file:///r/a/C.kt', range: {start: {line: 1}, end: {line: 2}}},
  ], total: 2, completeness: 'indexed'}}, [ROOT])
  expect(sym.hits.map(h => [h.file, h.line, h.nameLine])).toEqual([['a/B.kt', 10, 11], ['a/C.kt', 2, null]])
  expect(sym.outcome).toBe('ok')
  const err = fspOutcome(req, {error: {code: -32602, message: 'regex parse error: look-around'}}, [ROOT])
  expect(err.outcome).toBe('unsupported')
})
