import {expect, test} from 'bun:test'
import {byDesign, declLines, hitDecls, symbolTruth, textTruth} from '../lib/grade.mjs'

const texts = {
  'a/Foo.kt': ['package a', '', '@Service', 'class Foo(val name: String) {', '  fun Foo.render() = name', '  fun render(x: Int) = x', '}', 'fun use() = Foo("x").render()'].join('\n'),
  'b/Bar.java': ['class Bar {', '  @Override', '  public List<String> render(int x) {', '    return render(x + 1);', '  }', '  void call() { render(1); }', '  abstract String render();', '}'].join('\n'),
  'c/Gone.kt': null,
}
const fileText = f => texts[f] ?? null

test('text truth: every matching line once, by the case rule; an unreadable file is set apart', () => {
  const lit = {kind: 'text', mode: 'literal', q: 'render', caseRule: 'sensitive'}
  const t = textTruth(lit, ['a/Foo.kt', 'c/Gone.kt'], fileText)
  expect([...t.truth].sort()).toEqual(['a/Foo.kt:5', 'a/Foo.kt:6', 'a/Foo.kt:8'])
  expect(t.unreadable).toEqual(['c/Gone.kt'])
  const insensitive = textTruth({...lit, q: 'FOO(', caseRule: 'insensitive'}, ['a/Foo.kt'], fileText)
  expect([...insensitive.truth]).toEqual(['a/Foo.kt:4', 'a/Foo.kt:8'])
  // An inline flag of the pattern wins over the case rule.
  const re = textTruth({kind: 'regex', mode: 'regex', q: '(?i)class\\s+FOO', caseRule: 'sensitive'}, ['a/Foo.kt'], fileText)
  expect([...re.truth]).toEqual(['a/Foo.kt:4'])
})

test('declarations: a keyword before the name, a Kotlin receiver, a Java method header; never a call or a return', () => {
  expect(declLines(texts['a/Foo.kt'], 'render', false)).toEqual([5, 6])
  expect(declLines(texts['a/Foo.kt'], 'name', false)).toEqual([4])
  expect(declLines(texts['a/Foo.kt'], 'Foo', false)).toEqual([4])
  expect(declLines(texts['b/Bar.java'], 'render', true)).toEqual([3, 7])
  // A method without a body is a declaration; a call statement, an assignment and an `else` branch are not.
  const iface = ['interface R {', '  void render(int x) throws IOException;', '  String render(String a, int b);', '}', '    render(x);', '    String s = render(x);', '    else render(y);', '    List<String> l = render(z);'].join('\n')
  expect(declLines(iface, 'render', true)).toEqual([2, 3])
})

test('a qualified symbol is looked up only in the files that declare its class', () => {
  const decls = symbolTruth({q: 'Bar.render'}, ['a/Foo.kt', 'b/Bar.java'], fileText)
  expect([...decls]).toEqual([['b/Bar.java', [3, 7]]])
})

test('a hit with a name line stands for that line alone; the IDE hit for the declarations 40 lines from its start', () => {
  const decls = symbolTruth({q: 'render'}, ['a/Foo.kt', 'b/Bar.java'], fileText)
  // accio points at the name: exact.
  expect(hitDecls('accio', {file: 'b/Bar.java', line: 3}, decls)).toEqual([3])
  expect(hitDecls('accio-serve', {file: 'b/Bar.java', line: 4}, decls)).toEqual([])
  // FSP says the name in selectionRange; its range starts at the annotation.
  expect(hitDecls('fsp', {file: 'b/Bar.java', line: 2, endLine: 5, nameLine: 3}, decls)).toEqual([3])
  expect(hitDecls('fsp', {file: 'b/Bar.java', line: 2, endLine: 5, nameLine: 4}, decls)).toEqual([])
  // Without a name line the window holds: an annotation start counts, and so does the overload below it.
  expect(hitDecls('fsp', {file: 'b/Bar.java', line: 2, endLine: 5, nameLine: null}, decls)).toEqual([3])
  expect(hitDecls('ijproxy', {file: 'b/Bar.java', line: 2}, decls)).toEqual([3, 7])
  // A hit outside the files of the truth stands for nothing.
  expect(hitDecls('accio', {file: 'x/Y.kt', line: 1}, decls)).toEqual([])
})

test('a file a tool leaves out by a documented default counts for neither, unless the query names it', () => {
  const f = 'plugins/air/openspec/changes/archive/2026-11-17-x/tasks.md'
  expect(byDesign(f)?.tool).toBe('accio')
  expect(byDesign(f, ['plugins/air/**'])?.tool).toBe('accio')
  // A scope inside the archive, or accio's @archive, searches it: the file is graded as any other.
  expect(byDesign(f, ['plugins/air/openspec/changes/archive/'])).toBeNull()
  expect(byDesign(f, ['@archive'])).toBeNull()
  expect(byDesign('plugins/air/openspec/specs/a/spec.md')).toBeNull()
  expect(byDesign('docs/archive/old.md')).toBeNull()
})
