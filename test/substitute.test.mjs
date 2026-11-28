import {expect, test} from 'bun:test'
import {simpleName, substituteRequest, substituteScore} from '../lib/substitute.mjs'
import {checkSubstitutes} from '../lib/checks.mjs'

const ROOT = '/r'
const rel = u => u.slice('file:///r/'.length)

test('the name the agent searches for: the last segment of a qualified name, a member, a Kotlin or C++ path', () => {
  expect(simpleName('PsiFile.getVirtualFile')).toBe('getVirtualFile')
  expect(simpleName('com.intellij.psi.PsiFile')).toBe('PsiFile')
  expect(simpleName('Foo#bar')).toBe('bar')
  expect(simpleName('ns::Foo')).toBe('Foo')
  expect(simpleName('AIR_LOCAL_APP_FULL_ACCESS_REGISTRY_KEY')).toBe('AIR_LOCAL_APP_FULL_ACCESS_REGISTRY_KEY')
  expect(simpleName('how does X work')).toBeNull()
})

test('the substitute request: the name as a whole word, case-sensitive, in the scopes of the call', () => {
  const r = substituteRequest('PsiFile.getVirtualFile', ['platform/', '!**/testData/**'], ROOT, 5000)
  expect(r).toEqual({method: 'workspace/textSearch', params: {query: '\\bgetVirtualFile\\b', isRegExp: true, isCaseSensitive: true, maxResults: 5000, dirs: ['file:///r/platform'], excludes: ['**/testData/**']}})
  expect(substituteRequest('a.b', ['*.kt'], ROOT, 10).params.includes).toEqual(['**/*.kt'])
  // A scope without a slash or a dot is a directory, as accio reads it, not a file of that name.
  expect(substituteRequest('AirCliLaunch', ['plugins/air'], ROOT, 10).params.dirs).toEqual(['file:///r/plugins/air'])
  expect(substituteRequest('a', ['plugins/air/A.kt'], ROOT, 10).params.includes).toEqual(['plugins/air/A.kt'])
  expect(substituteRequest('$x.y$', [], ROOT, 10).params.query).toBe('\\by\\$\\b')
  expect(substituteRequest('what calls this', [], ROOT, 10).unsupported).toContain('no identifier')
})

test('the score: the lines to read, and the checkout files of accio’s answer the text does not hold', () => {
  const accio = [{file: 'a/A.kt', line: 3}, {file: 'a/A.kt', line: 9}, {file: 'b/B.kt', line: 1}, {file: '@lib/x-1/X.java', line: 2}]
  const text = [{uri: 'file:///r/a/A.kt', matches: [{}, {}, {}]}, {uri: 'file:///r/c/C.kt', matches: [{}]}]
  expect(substituteScore(accio, text, rel)).toEqual({accioUses: 3, accioFiles: 2, libHits: 1, textLines: 4, textFiles: 2, fileRecall: 0.5, missedFiles: ['b/B.kt'], missedCount: 1})
  // Only library hits: no checkout file to hold, no recall.
  expect(substituteScore([{file: '@lib/x-1/X.java', line: 2}], text, rel).fileRecall).toBeNull()
})

test('substitutes: every sampled kind asked, no FSP error', () => {
  const ok = {substituteMeta: {kinds: {references: {asked: 2}}}, substitutes: [{kind: 'references', q: 'a', text: {error: null}, accioFiles: 1, fileRecall: 1}]}
  expect(checkSubstitutes(ok)).toEqual([])
  expect(checkSubstitutes({rows: []})).toEqual(['capabilities: no substitutes; step 14 ran without --fsp'])
  expect(checkSubstitutes({...ok, substituteMeta: {kinds: {references: {asked: 0, noLongerAnswered: 3, noForm: 1}}}})).toEqual(['substitutes references: no call asked (3 no longer answered, 1 with no text form)'])
  expect(checkSubstitutes({...ok, substitutes: [{...ok.substitutes[0], text: {error: 'boom'}}]})).toEqual(['substitutes references a: FSP error boom'])
})
