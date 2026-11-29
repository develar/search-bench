// What an agent without accio types for the same question: the rg command of each accio call, what Claude Code's Bash
// shows of its output, and the Read calls an answer that carries source saves. Step 16 runs both and counts the
// difference. The substitute keeps the question, never accio's hindsight: the pattern comes from the call's query,
// flags and scope; accio's answer only tells which files the agent was after (the found check) and which source it got
// without a Read.
import {resolve} from 'node:path'
import {parseAccioArgv, simpleCommands} from './accio-cmd.mjs'
import {escapeRegex} from './query.mjs'
import {simpleName} from './substitute.mjs'

// Claude Code's Bash keeps the first 30 000 characters of a command's output (BASH_MAX_OUTPUT_LENGTH's default).
export const BASH_MAX_CHARS = 30_000
// Its Read returns at most 2000 lines, each cut at 2000 characters, as `cat -n`: the number right-aligned in six
// columns, a tab, the line.
export const READ_MAX_LINES = 2000
export const READ_MAX_LINE = 2000

// Bytes per o200k token, from accio's tokens suite (accio bench/results/tokens.json, o200k_base/tiktoken-rs-0.12.1):
// accio's text answers 3.3–4.7 (median 3.9), rg's output 4.0–4.9 (median 4.3), source bodies 4.1–4.7 (4.2). The rg
// ratio is the higher one: it gives rg fewer tokens for its bytes, so the saving errs low.
export const BYTES_PER_TOKEN = {accio: 3.9, rg: 4.3, read: 4.2}
export const tokensOf = (bytes, source) => bytes / BYTES_PER_TOKEN[source]

// The words a declaration starts with in the languages of the checkouts.
const DECL_WORDS = 'class|interface|object|enum|record|annotation|fun|function|def|fn|struct|trait|type|typealias|val|var|const|let|func|mod|module|namespace|impl|extension|protocol|macro_rules!'
// Paths `--no-tests` leaves out, as an agent's rg would say it.
const NO_TESTS = ['!**/test/**', '!**/tests/**', '!**/testData/**', '!**/testSrc/**', '!*Test.*', '!*Tests.*', '!*_test.*', '!*.test.*', '!*.spec.*']
// The filters an agent pipes a search into; anything else makes the pipe unreplayable.
const FILTERS = new Set(['head', 'tail', 'grep', 'rg', 'sed', 'cut', 'wc', 'sort', 'uniq', 'awk', 'tr', 'jq', 'cat', 'column', 'less'])

export function shellQuote(s) {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`
}

// The pipe the agent put after this accio invocation (`| head -20`), as a shell string, when the invocation asks one
// query: several queries share one pipe, and a cut of the joint output says nothing of one of them. `null`: no pipe;
// `{unreplayable}`: a pipe into something other than a filter.
export function pipeSuffix(raw, sub, q) {
  const cmds = simpleCommands(raw ?? '')
  for (let k = 0; k < cmds.length; k++) {
    const argv = cmds[k].argv
    const at = argv.findIndex(a => a.split('/').at(-1) === 'accio')
    if (at < 0) continue
    const parsed = parseAccioArgv(argv.slice(at + 1))
    if (parsed.sub !== sub || (q && !parsed.queries.includes(q))) continue
    if (cmds[k].sepAfter !== '|') return null
    if (parsed.queries.length > 1) return null
    const parts = []
    for (let j = k + 1; j < cmds.length; j++) {
      const prog = cmds[j].argv[0]?.split('/').at(-1)
      if (!FILTERS.has(prog)) return {unreplayable: prog}
      parts.push(cmds[j].argv.map(shellQuote).join(' '))
      if (cmds[j].sepAfter !== '|') break
    }
    return parts.length ? parts.join(' | ') : null
  }
  return null
}

// What the agent sees of a command's output: the pipe applied, then Bash's cap. `{text, cut}`.
export function bashView(text) {
  return text.length > BASH_MAX_CHARS ? {text: text.slice(0, BASH_MAX_CHARS), cut: true} : {text, cut: false}
}

// accio's scopes as rg arguments: a directory or file stays a path, a glob or an exclusion is `-g`.
export function rgScopes(scopes) {
  const paths = []
  const globs = []
  for (const s of scopes ?? []) {
    if (!s) continue
    if (s.startsWith('!') || /[*?[{]/.test(s)) globs.push('-g', s)
    else paths.push(s.replace(/^\.\//, ''))
  }
  return {paths, globs}
}

// The identifiers of a question in words (`context`, `semantic`): code-shaped words first (CamelCase, snake_case,
// dotted, `--flags`), else the longest plain words. At most three; an agent greps for a few, not for the sentence.
const STOP = new Set(['should', 'would', 'could', 'where', 'which', 'there', 'their', 'about', 'after', 'before', 'between', 'through', 'without', 'within', 'because', 'every', 'other', 'these', 'those', 'while', 'being', 'into', 'from', 'when', 'what', 'with', 'that', 'this', 'does', 'make', 'change', 'instead', 'including', 'identify', 'explain', 'locate', 'answer'])
export function questionWords(q) {
  const words = [...new Set((q.match(/[A-Za-z_$][\w$]*(?:[.:#]+[A-Za-z_$][\w$]*)*/g) ?? []))]
  const code = words.filter(w => /[a-z][A-Z]|_|[.:#]/.test(w) || /^[A-Z][a-z]+[A-Z]/.test(w)).map(w => w.split(/[.:#]+/).at(-1))
  if (code.length) return [...new Set(code)].sort((a, b) => b.length - a.length).slice(0, 3)
  return words.filter(w => w.length >= 6 && !STOP.has(w.toLowerCase())).sort((a, b) => b.length - a.length).slice(0, 3)
}

// The rg command of an accio call, relative to the call's directory: `{argv}` for a search, `{files: {paths, test}}`
// for a file-name search (rg lists the files, the name test is the agent's `| rg name`), or `{unsupported}`.
// `kind` is step 1's: text, regex, file, symbol, references, implementations, semantic, context, trace, impact, tests.
export function rgPlan(call) {
  const plan = rgPlanOf(call)
  // The paths come last: a narrower search swaps them (`args` + other paths).
  if (plan.argv) plan.args = plan.argv.slice(0, plan.argv.length - rgScopes(call.args?.scope).paths.length)
  return plan
}

function rgPlanOf(call) {
  const {q = '', scope = [], flags = {}} = call.args ?? {}
  const {paths, globs} = rgScopes(scope)
  const g = [...globs]
  if (flags['--no-tests']) for (const x of NO_TESTS) g.push('-g', x)
  const ctx = flags['--context'] ?? flags['-C']
  const around = ctx && ctx !== true ? ['-C', String(ctx)] : []
  const lOnly = flags['--files'] ? ['-l'] : []
  const word = n => ['-w', '-e', escapeRegex(n)]
  switch (call.kind) {
    case 'text':
      if (!q) return {unsupported: 'no query'}
      return {argv: ['rg', '-n', flags['-i'] ? '-i' : '-S', ...lOnly, ...around, '-F', '-e', q, ...g, ...paths]}
    case 'regex':
      if (!q) return {unsupported: 'no query'}
      return {argv: ['rg', '-n', flags['-i'] ? '-i' : '-S', ...lOnly, ...around, '-e', q, ...g, ...paths]}
    case 'file': {
      const test = fileTest(q)
      if (!test) return {unsupported: 'no name'}
      return {files: {paths, globs: g, test}}
    }
    case 'symbol': {
      const name = simpleName(q)
      if (!name) return {unsupported: `no identifier in ${JSON.stringify(q)}`}
      return {argv: ['rg', '-n', '-e', `\\b(${DECL_WORDS})\\s+${escapeRegex(name)}\\b`, ...g, ...paths]}
    }
    case 'references':
    case 'trace':
    case 'impact':
    case 'tests': {
      const name = simpleName(q)
      if (!name) return {unsupported: `no identifier in ${JSON.stringify(q)}`}
      return {argv: ['rg', '-n', ...word(name), ...g, ...paths]}
    }
    case 'implementations': {
      const name = simpleName(q)
      if (!name) return {unsupported: `no identifier in ${JSON.stringify(q)}`}
      const n = escapeRegex(name)
      // Java/Kotlin/TS supertypes after `extends`, `implements`, `:`; a Rust `impl Trait for Type`.
      return {argv: ['rg', '-n', '-e', `(extends|implements|:)\\s+[\\w.<>, ]*\\b${n}\\b`, '-e', `\\bimpl(<[^>]*>)?\\s+[\\w:]*\\b${n}\\b`, ...g, ...paths]}
    }
    case 'semantic':
    case 'context': {
      const words = questionWords(q)
      if (!words.length) return {unsupported: 'no word to grep for'}
      return {argv: ['rg', '-n', '-i', '-w', ...words.flatMap(w => ['-e', escapeRegex(w)]), ...g, ...paths], words}
    }
  }
  return {unsupported: `kind ${call.kind}`}
}

// `accio files` patterns: a glob tests the path the way `rg --files -g` does (a pattern without `/` names the file), a
// plain name is a case-insensitive part of the path, as `rg --files | rg -i name`.
export function fileTest(q) {
  if (!q) return null
  if (/[*?[{]/.test(q)) {
    const re = globRe(q.includes('/') ? q.replace(/^\.\//, '') : q)
    return q.includes('/') ? p => re.test(p) : p => re.test(p.split('/').at(-1))
  }
  const needle = q.toLowerCase()
  return p => p.toLowerCase().includes(needle)
}

function globRe(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        }
        else {
          re += '.*'
          i++
        }
      }
      else re += '[^/]*'
    }
    else if (c === '?') re += '[^/]'
    else if (c === '{') {
      const end = glob.indexOf('}', i)
      if (end < 0) re += '\\{'
      else {
        re += '(?:' + glob.slice(i + 1, end).split(',').map(escapeRegex).join('|') + ')'
        i = end
      }
    }
    else if (c === '[') {
      const end = glob.indexOf(']', i)
      if (end < 0) re += '\\['
      else {
        re += glob.slice(i, end + 1).replace(/^\[!/, '[^')
        i = end
      }
    }
    else re += escapeRegex(c)
  }
  return new RegExp(`^${re}$`)
}

// The files rg's output names: `path:line:text`, `path-line-text` of a context line, `path` of `-l` and `--files`.
export function rgFiles(text) {
  const files = new Set()
  for (const line of text.split('\n')) {
    if (!line || line === '--') continue
    const m = /^(.+?)(?::\d+:|-\d+-)/.exec(line)
    files.add(m ? m[1] : line)
  }
  return files
}

// Every file an accio JSON answer names, in its order, outside the libraries: the `file` of hits, roots and their
// children, tests, impact's files, the paths and directories of `files`. Not its `alternatives`: hits outside the asked scope are not the answer.
export function answerFiles(obj) {
  const out = []
  const seen = new Set()
  const add = f => {
    if (typeof f === 'string' && f && !f.startsWith('@lib/') && !seen.has(f)) {
      seen.add(f)
      out.push(f)
    }
  }
  const walk = v => {
    if (Array.isArray(v)) return v.forEach(walk)
    if (!v || typeof v !== 'object') return
    add(v.file)
    // `files` answers with paths and directory matches (`{dir: 'a/b/', files: 3}`).
    if (Array.isArray(v.hits)) v.hits.forEach(h => typeof h === 'string' && add(h))
    if (typeof v.dir === 'string') add(v.dir.endsWith('/') ? v.dir : v.dir + '/')
    for (const [k, x] of Object.entries(v)) if (k !== 'note' && k !== 'alternatives' && typeof x === 'object') walk(x)
  }
  walk(obj)
  return out
}

// Whether an accio JSON answer names a library file: rg has no way to them.
export function answerHasLibrary(obj) {
  return JSON.stringify(obj ?? null).includes('"@lib/')
}

// The names on each level of a call tree below its roots (`trace`): [[level 2 names], [level 3 names], …]. The rg
// substitute walks a level with one more search for the names of the level above.
export function treeLevels(obj) {
  const levels = []
  const walk = (nodes, depth) => {
    for (const n of nodes ?? []) {
      if (depth > 0 && n.name) (levels[depth - 1] ??= new Set()).add(n.name)
      walk(n.children, depth + 1)
    }
  }
  for (const a of Array.isArray(obj) ? obj : [obj]) walk(a?.roots, 0)
  return levels.map(s => [...s])
}

// The source an answer printed (`symbol --source-lines`, `context` bodies): numbered lines `N  text`, at any indent.
// `blocks`: runs of consecutive lines, the Read calls an agent without accio makes for them (at least one each).
// `readBytes`: the bytes Read returns for exactly those lines, the least an agent without accio reads to see them.
export function sourceShown(text) {
  let lines = 0
  let readBytes = 0
  let blocks = 0
  let prev = null
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)  (.*)$/.exec(line)
    if (!m) {
      prev = null
      continue
    }
    const n = Number(m[1])
    if (prev == null || n !== prev + 1) blocks++
    prev = n
    lines++
    readBytes += readLineBytes(n, m[2])
  }
  return {lines, blocks, readBytes}
}

function readLineBytes(n, text) {
  return Math.max(6, String(n).length) + 1 + Buffer.byteLength(text.slice(0, READ_MAX_LINE)) + 1
}

// The bytes Read returns for a whole file: the first 2000 lines, each cut at 2000 characters, as `cat -n`.
export function readFileBytes(content) {
  const lines = content.split('\n')
  if (lines.at(-1) === '') lines.pop()
  let bytes = 0
  for (let i = 0; i < Math.min(lines.length, READ_MAX_LINES); i++) bytes += readLineBytes(i + 1, lines[i])
  return bytes
}

// The kinds whose answer carries source the agent would otherwise Read.
export const SOURCE_KINDS = new Set(['symbol', 'context', 'trace', 'impact'])

// The directory a call ran in: the session's, or the one its command went to (`cd <checkout> && accio …`). Its
// repository (`repoOf`) is the call's, whatever the session's.
export const callDir = c => resolve(c.cwd ?? '/', c.args?.cwd ?? '.')
