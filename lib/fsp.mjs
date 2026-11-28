// The FSP form of a corpus entry (file-search-protocol: workspace/textSearch, fileSearch, symbolSearch) and the
// reading of its answer into the hits the grader compares. The form keeps the meaning of the entry: the case rule,
// the scopes and the limit. An entry FSP cannot say in one request is `unsupported`, never filtered on the client.
import {join} from 'node:path'

const GLOB_CHARS = /[*?[{\\]/

// Scopes in explicit repo-relative form (`dir/**`, `a/**/*.kt`, `path/File.kt`, `!glob`) to FSP filters.
// `dirs` when every positive scope is a plain directory, `includes` otherwise; `!` scopes go to `excludes`.
export function fspScopes(scopes, root) {
  const inc = scopes.filter(s => !s.startsWith('!'))
  const excludes = scopes.filter(s => s.startsWith('!')).map(s => s.slice(1))
  const dirOf = s => (s.endsWith('/**') && !GLOB_CHARS.test(s.slice(0, -3)) ? s.slice(0, -3) : null)
  if (inc.length && inc.every(dirOf)) return {dirs: inc.map(s => 'file://' + join(root, dirOf(s))), includes: [], excludes}
  return {dirs: [], includes: inc, excludes}
}

// A leading inline flag group of a regex: `(?i)`, `(?-i)`, `(?im)`. FSP folds case through `isCaseSensitive`,
// never through `(?i)` (PROTOCOL §6), so the flag moves into the request.
function splitInlineCase(q, sensitive) {
  const lead = /^\(\?([a-z]*)(?:-([a-z]*))?\)/.exec(q)
  if (!lead) return {query: q, sensitive}
  const on = lead[1] ?? ''
  const off = lead[2] ?? ''
  if (on.includes('i')) sensitive = false
  if (off.includes('i')) sensitive = true
  const keepOn = on.replace('i', '')
  const keepOff = off.replace('i', '')
  const rest = keepOn || keepOff ? `(?${keepOn}${keepOff ? '-' + keepOff : ''})` : ''
  return {query: rest + q.slice(lead[0].length), sensitive}
}

// Returns {method, params} or {unsupported: reason}.
export function fspRequest(e, root, limit) {
  const sc = fspScopes(e.scopes ?? [], root)
  const filters = {...(sc.dirs.length ? {dirs: sc.dirs} : {}), ...(sc.excludes.length ? {excludes: sc.excludes} : {})}
  if (e.kind === 'text' || e.kind === 'regex') {
    const sensitive = e.caseRule === 'sensitive'
    let query = e.q
    let isCaseSensitive = sensitive
    if (e.kind === 'regex') ({query, sensitive: isCaseSensitive} = splitInlineCase(e.q, sensitive))
    return {
      method: 'workspace/textSearch',
      params: {query, isRegExp: e.kind === 'regex', isCaseSensitive, maxResults: limit, ...filters, ...(sc.includes.length ? {includes: sc.includes} : {})},
    }
  }
  if (e.kind === 'file') {
    // The explicit glob of the entry, the one the IDE form carries: a glob without `/` means the file name anywhere
    // (`**/X*`), as accio and the IDE read it; FSP anchors a pattern at the folder, so the bare `X*` would mean the
    // root only. A substring becomes `**/*[Pp]lugin.xml*`.
    const glob = e.ijproxy?.args?.q
    if (!glob) return {unsupported: 'no glob form'}
    // `includes` is a union, so the glob of the query and include scopes cannot share it: FSP has no form for both.
    if (sc.includes.length) return {unsupported: 'file glob with glob or file scopes: includes is a union, no request says both'}
    return {method: 'workspace/fileSearch', params: {query: '', includes: [glob], maxResults: limit, ...filters}}
  }
  if (e.kind === 'symbol') {
    // symbolSearch takes `dirs` only: a file or glob scope has no form.
    if (sc.includes.length) return {unsupported: 'symbol with a file or glob scope: symbolSearch takes dirs only'}
    if (sc.excludes.length) return {unsupported: 'symbol with an exclude scope: symbolSearch takes dirs only'}
    return {
      method: 'workspace/symbolSearch',
      params: {query: e.q, matchMode: 'exact', isCaseSensitive: true, maxResults: limit, ...(sc.dirs.length ? {dirs: sc.dirs} : {})},
    }
  }
  return {unsupported: `no FSP form for ${e.kind}`}
}

function relPath(uri, roots) {
  const p = decodeURIComponent(uri.replace(/^file:\/\//, ''))
  for (const r of roots) if (p.startsWith(r + '/')) return p.slice(r.length + 1)
  return p
}

// The answer of a request to {outcome, hits, complete, completeness, note}.
export function fspOutcome(req, r, roots) {
  if (r.timeout) return {outcome: 'timeout', hits: [], complete: false, error: 'client timeout'}
  if (r.error) {
    const msg = `${r.error.code} ${r.error.message}`
    const unsupported = r.error.code === -32602 && /regex|pattern|parse|syntax|look-around|backreference/i.test(r.error.message)
    return {outcome: unsupported ? 'unsupported' : 'error', hits: [], complete: null, error: msg.slice(0, 400)}
  }
  const res = r.result ?? {}
  let hits = []
  if (req.method === 'workspace/textSearch') {
    for (const f of res.results ?? []) {
      const file = relPath(f.uri, roots)
      for (const m of f.matches ?? []) hits.push({file, line: m.range.start.line + 1, endLine: m.range.end.line + 1})
    }
  }
  else if (req.method === 'workspace/fileSearch') {
    hits = (res.results ?? []).map(f => ({file: relPath(f.uri, roots), line: null, kind: f.matchKind}))
  }
  else {
    hits = (res.results ?? []).map(s => ({
      file: relPath(s.uri, roots), line: s.range.start.line + 1, endLine: s.range.end.line + 1,
      // The line of the name, which the grader holds against the declaration lines; none without a selectionRange.
      nameLine: s.selectionRange ? s.selectionRange.start.line + 1 : null, name: s.name, kind: s.kind, container: s.container,
    }))
  }
  const complete = !res.limitHit
  return {
    outcome: res.completeness === 'partial' ? 'partial' : complete ? 'ok' : 'cut',
    hits, complete, completeness: res.completeness ?? null, note: res.note ?? null, total: res.total ?? null,
  }
}
