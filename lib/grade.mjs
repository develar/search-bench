// The truth the grader (step 5) holds an answer against: the lines of a text or regex query in the candidate files,
// and the declaration lines of a symbol query. Pure functions over file texts, so that `test/grade.test.mjs` can hold
// them to cases.
import {escapeRegex} from './query.mjs'
import {toJsRegex} from './translate.mjs'

export function lineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

export function lineOf(starts, offset) {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

// The JS regex of a text or regex entry, by the case rule of the tool the agent asked; an inline flag in the pattern
// wins. Null when the pattern has no JS form.
export function matcherOf(e) {
  if (e.mode === 'literal') return {source: escapeRegex(e.q), flags: 'gm' + (e.caseRule === 'insensitive' ? 'i' : '')}
  const q = e.origin === 'ijproxy' ? e.ijproxy.args.q : e.q
  return toJsRegex(q, e.caseRule)
}

// Every `file:line` of the files that matches the entry; `fileText(f)` is the snapshot text or null (unreadable).
export function textTruth(e, files, fileText) {
  const m = matcherOf(e)
  if (!m) return null
  const re = new RegExp(m.source, m.flags)
  const truth = new Set()
  const unreadable = []
  for (const f of files) {
    const t = fileText(f)
    if (t == null) {
      unreadable.push(f)
      continue
    }
    const starts = lineStarts(t)
    re.lastIndex = 0
    let x
    let guard = 0
    while ((x = re.exec(t)) && guard++ < 100000) {
      truth.add(`${f}:${lineOf(starts, x.index)}`)
      if (x[0].length === 0) re.lastIndex++
    }
  }
  return {truth, unreadable}
}

const DECL_KEYWORDS = '(?:class|interface|object|enum|record|struct|trait|fun|def|fn|val|var|const|let|type|typealias|func|function|module|impl|macro_rules!)'

// The lines that declare `name`: a declaration keyword before the name (a Kotlin receiver `Foo.name` included), or in
// a Java file a method header (modifiers, a return type, the name, `(`) that is not a call or a `return`. A header that
// ends in `;` is a method without a body (abstract, native, every method of an interface) when its parameters close on
// the line and nothing is assigned: `String s = render(x);` and `render(x);` have no return type before the name.
export function declLines(text, name, java = true) {
  const lines = text.split('\n')
  const out = []
  const kw = new RegExp(`\\b${DECL_KEYWORDS}\\s+(?:<[^>]*>\\s*)?(?:[\\w.]+\\.)?${escapeRegex(name)}\\b(?!\\.\\w)`)
  const javaMethod = new RegExp(`^\\s*(?:@\\w+(?:\\([^)]*\\))?\\s+)*(?:(?:public|private|protected|static|final|abstract|synchronized|default|native|override|open|internal|suspend|@\\w+(?:\\([^)]*\\))?)\\s+)*[\\w<>\\[\\],.?][\\w<>\\[\\],.? ]*\\s+${escapeRegex(name)}\\s*\\(`)
  const bodiless = new RegExp(`${escapeRegex(name)}\\s*\\([^()]*\\)\\s*(?:throws\\s+[\\w.,\\s]+)?;\\s*$`)
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (!l.includes(name)) continue
    const javaHeader = java && javaMethod.test(l) && !/\b(return|new|throw|else|case|yield|assert)\b/.test(l)
    if (kw.test(l) || (javaHeader && (!/;\s*$/.test(l) || (bodiless.test(l) && !l.includes('='))))) out.push(i + 1)
  }
  return out
}

// file → the declaration lines of the entry's name (`Class.name`: only in files that declare `Class`).
export function symbolTruth(e, files, fileText) {
  const parts = e.q.split('.')
  const name = parts.at(-1)
  const cls = parts.length > 1 ? parts[0] : null
  const decls = new Map()
  for (const f of files) {
    const t = fileText(f)
    if (t == null) continue
    if (cls && !new RegExp(`\\b(class|interface|object|enum|struct|trait|impl)\\s+${escapeRegex(cls)}\\b`).test(t)) continue
    const d = declLines(t, name, f.endsWith('.java'))
    if (d.length) decls.set(f, d)
  }
  return decls
}

// The line of a symbol hit's name, when the tool says it: FSP's `selectionRange` (`nameLine`), accio's `line` (accio
// points at the name). The IDE gives the start of the declaration only.
export const nameLineOf = (tool, h) => h.nameLine ?? (tool === 'accio' || tool === 'accio-serve' ? h.line : null)

// The declaration lines a symbol hit stands for. A hit with a name line stands for that line alone, when it declares
// the name: exact. A hit without one (the IDE) stands for the declaration lines within 40 lines from its start, as its
// start may be KDoc or annotations; a nearby declaration of the same name then counts too.
export function hitDecls(tool, h, decls) {
  const d = decls.get(h.file)
  if (!d || h.line == null) return []
  const at = nameLineOf(tool, h)
  if (at != null) return d.includes(at) ? [at] : []
  const end = Math.min(h.endLine ?? h.line + 40, h.line + 40)
  return d.filter(x => x >= h.line && x <= end)
}

// A tool's documented default that leaves files out of a search unless the query names them. A file it covers is
// graded for neither tool: not a miss of the tool that leaves it out, not a hit of the tool that returns it. Each
// entry names its source; a default without one is a miss like any other.
export const BY_DESIGN = [
  {
    tool: 'accio', what: 'OpenSpec’s archive',
    source: 'decision 2026-11-10-openspec-archive-is-history; the note of the answer names the files left out (accio#1312)',
    covers: f => /(^|\/)openspec\/changes\/archive\//.test(f),
    // A scope inside the archive, or accio's `@archive` scope, searches it.
    namedBy: scopes => scopes.some(s => /openspec\/changes\/archive/.test(s) || s.includes('@archive')),
  },
]

// The default that leaves `file` out of a query with these scopes, or null.
export function byDesign(file, scopes = []) {
  return BY_DESIGN.find(d => d.covers(file) && !d.namedBy(scopes)) ?? null
}
