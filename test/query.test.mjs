import {expect, test} from 'bun:test'
import {libHitNames} from '../lib/query.mjs'

const hit = (file, name, fqn) => ({file, name, ...(fqn ? {fqn} : {})})

test('a library hit names the asked declaration: the simple name, then every asked qualifier', () => {
  const scope = hit('@lib/kotlinx-coroutines-core-jvm-1.10.2/commonMain/CoroutineScope.kt', 'CoroutineScope', 'kotlinx.coroutines.CoroutineScope')
  expect(libHitNames(scope, 'CoroutineScope')).toBe(true)
  expect(libHitNames(scope, 'kotlinx.coroutines.CoroutineScope')).toBe(true)
  expect(libHitNames(scope, 'coroutines.CoroutineScope')).toBe(true)
  // Another declaration in a library is a wrong answer.
  expect(libHitNames(scope, 'MyCoroutineScope')).toBe(false)
  expect(libHitNames(scope, 'other.CoroutineScope')).toBe(false)
  expect(libHitNames(hit('@lib/x-1/a/MyCoroutineScope.kt', 'MyCoroutineScope', 'a.MyCoroutineScope'), 'CoroutineScope')).toBe(false)
})

test('a nested class is a binary name in fqn', () => {
  const h = hit('@lib/acp-0.9/com/agentclientprotocol/model/SessionUpdate.kt', 'ToolCall', 'com.agentclientprotocol.model.SessionUpdate$ToolCall')
  expect(libHitNames(h, 'com.agentclientprotocol.model.SessionUpdate.ToolCall')).toBe(true)
  expect(libHitNames(h, 'SessionUpdate.ToolCall')).toBe(true)
  expect(libHitNames(h, 'Other.ToolCall')).toBe(false)
})

test('a member has no fqn: its owner is the path inside the archive', () => {
  const m = hit('@lib/jna-5.15.0/com/sun/jna/Native.java', 'loadNativeDispatchLibrary')
  expect(libHitNames(m, 'Native.loadNativeDispatchLibrary')).toBe(true)
  expect(libHitNames(m, 'loadNativeDispatchLibrary')).toBe(true)
  expect(libHitNames(m, 'Library.loadNativeDispatchLibrary')).toBe(false)
  expect(libHitNames(m, 'Native.load')).toBe(false)
})
