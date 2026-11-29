import {describe, expect, test} from 'bun:test'
import {BASH_MAX_CHARS, answerFiles, bashView, fileTest, pipeSuffix, questionWords, readFileBytes, rgFiles, rgPlan, sourceShown, treeLevels} from '../lib/shell.mjs'

const call = (kind, q, flags = {}, scope = []) => ({kind, args: {q, flags, scope}})

describe('rgPlan keeps the question of the call', () => {
  test('text is a fixed string, smart case, in the scope', () => {
    expect(rgPlan(call('text', 'a.b(', {}, ['src/', '*.kt', '!**/gen/**'])).argv)
      .toEqual(['rg', '-n', '-S', '-F', '-e', 'a.b(', '-g', '*.kt', '-g', '!**/gen/**', 'src/'])
  })
  test('locate --files lists files, -C keeps context, -i turns case off', () => {
    expect(rgPlan(call('text', 'x', {'--files': true, '-i': true})).argv).toEqual(['rg', '-n', '-i', '-l', '-F', '-e', 'x'])
    expect(rgPlan(call('regex', 'a|b', {'--context': '2'})).argv).toEqual(['rg', '-n', '-S', '-C', '2', '-e', 'a|b'])
  })
  test('--no-tests leaves the test paths out', () => {
    const argv = rgPlan(call('references', 'foo', {'--no-tests': true})).argv
    expect(argv).toContain('!**/testData/**')
  })
  test('symbol looks for a declaration of the last segment', () => {
    const argv = rgPlan(call('symbol', 'ExtensionPointName.create', {'--source-lines': true})).argv
    expect(argv.at(-1)).toMatch(/\\s\+create\\b$/)
    expect(new RegExp(argv.at(-1)).test('  fun create(name: String)')).toBe(true)
    expect(new RegExp(argv.at(-1)).test('  create(name)')).toBe(false)
    expect(new RegExp(rgPlan(call('symbol', 'verify')).argv.at(-1)).test('export async function verify(')).toBe(true)
  })
  test('references, trace, impact and tests look for the name as a word', () => {
    for (const k of ['references', 'trace', 'impact', 'tests']) expect(rgPlan(call(k, 'a::b::run')).argv).toEqual(['rg', '-n', '-w', '-e', 'run'])
  })
  test('implementations look for the name after a supertype word', () => {
    const argv = rgPlan(call('implementations', 'Disposable')).argv
    const res = argv.flatMap((a, i) => (argv[i - 1] === '-e' ? [new RegExp(a)] : []))
    const hit = line => res.some(re => re.test(line))
    expect(hit('class A : Disposable {')).toBe(true)
    expect(hit('class A implements Foo, Disposable {')).toBe(true)
    expect(hit('impl Disposable for A {')).toBe(true)
    expect(hit('impl<T> crate::Disposable for A<T> {')).toBe(true)
    expect(hit('Disposable.dispose(x)')).toBe(false)
  })
  test('a question in words greps for its identifiers', () => {
    expect(questionWords('make ExtensionPointName.create skip the read_action path')).toEqual(['read_action', 'create'])
    expect(questionWords('how does the daemon create error quick fixes')).toEqual(['daemon', 'create'].filter(w => w.length >= 6))
    expect(rgPlan(call('context', 'x y')).unsupported).toBeTruthy()
  })
  test('no identifier, no rg form', () => {
    expect(rgPlan(call('symbol', 'foo bar')).unsupported).toBeTruthy()
  })
  test('the paths come last, so a narrower search swaps them', () => {
    const p = rgPlan(call('references', 'x', {}, ['a/', 'b']))
    expect(p.args).toEqual(['rg', '-n', '-w', '-e', 'x'])
  })
})

describe('file names', () => {
  test('a glob without a slash names the file, a plain name is part of the path', () => {
    expect(fileTest('Service*.kt')('a/b/ServiceImpl.kt')).toBe(true)
    expect(fileTest('Service*.kt')('Service/a.kt')).toBe(false)
    expect(fileTest('src/**/*.rs')('src/a/b.rs')).toBe(true)
    expect(fileTest('route')('crates/cli/src/Route_hook.rs')).toBe(true)
  })
})

describe('what the agent sees', () => {
  test('Bash keeps the first 30 000 characters', () => {
    const v = bashView('x'.repeat(BASH_MAX_CHARS + 5))
    expect(v.cut).toBe(true)
    expect(v.text.length).toBe(BASH_MAX_CHARS)
    expect(bashView('abc')).toEqual({text: 'abc', cut: false})
  })
  test('the pipe after one query is the agent\'s; several queries share theirs', () => {
    expect(pipeSuffix("cd /x; accio symbol Foo --source-lines 2>&1 | head -20", 'symbol', 'Foo')).toBe('head -20')
    expect(pipeSuffix('accio symbol Foo | grep -v test | head -5; ls', 'symbol', 'Foo')).toBe('grep -v test | head -5')
    expect(pipeSuffix('accio symbol A B | head -20', 'symbol', 'A')).toBe(null)
    expect(pipeSuffix('accio references A', 'references', 'A')).toBe(null)
    expect(pipeSuffix('accio references A | python3 -c x', 'references', 'A')).toEqual({unreplayable: 'python3'})
  })
  test('rg output names its files', () => {
    expect([...rgFiles('a/b.kt:3:x\na/b.kt-4-y\n--\nc.rs:1:z\n')]).toEqual(['a/b.kt', 'c.rs'])
    expect([...rgFiles('a/b.kt\nc.rs\n')]).toEqual(['a/b.kt', 'c.rs'])
  })
})

describe('accio answers', () => {
  test('every file of an answer, libraries apart', () => {
    const obj = [{alternatives: [{hits: [{file: 'z.kt'}]}], hits: [{file: 'a.kt'}, {file: '@lib/x/y.java'}, {file: 'a.kt'}], roots: [{file: 'b.kt', children: [{file: 'c.kt'}]}], tests: [{file: 'd.kt'}]}]
    expect(answerFiles(obj)).toEqual(['a.kt', 'b.kt', 'c.kt', 'd.kt'])
    expect(answerFiles([{dirs: [{dir: 'crates/route/', files: 3}], hits: ['a.rs', 'b.rs']}])).toEqual(['a.rs', 'b.rs', 'crates/route/'])
  })
  test('the names on each level of a call tree', () => {
    const obj = [{roots: [{name: 'f', children: [{name: 'g', children: [{name: 'h', children: []}]}, {name: 'k', children: []}]}]}]
    expect(treeLevels(obj)).toEqual([['g', 'k'], ['h']])
  })
  test('source accio printed, and what Read returns for it', () => {
    const text = 'symbol: 1 hit\na.kt:3:1 class A  [lines 3-4 of 9]\n3  class A {\n4  }\n--  in this file: B 6-8\n  10: hit line\n    20  fun b() {\n    21  }\n'
    const s = sourceShown(text)
    expect(s.lines).toBe(4)
    expect(s.blocks).toBe(2)
    expect(s.readBytes).toBe((7 + 9 + 1) + (7 + 1 + 1) + (7 + 9 + 1) + (7 + 1 + 1))
  })
  test('a whole-file Read stops at 2000 lines', () => {
    expect(readFileBytes('ab\ncd\n')).toBe(2 * (7 + 2 + 1))
    expect(readFileBytes('x\n'.repeat(3000))).toBe(2000 * (7 + 1 + 1))
  })
})
