// What an agent does with FSP for a question FSP has no request for. `accio references X` and `accio implementations
// X` have no FSP form; the agent's substitute is a text search for the name as a word, and then reading the lines it
// returns. The share of calls with no FSP request says what accio's vocabulary holds that FSP lacks; this says what
// the missing request costs the agent: the lines to read through, and the uses the text does not hold (a Kotlin
// property `virtualFile` for `getVirtualFile`, a use through an alias or an override).
import {fspScopes} from './fsp.mjs'
import {escapeRegex} from './query.mjs'
import {accioScopeToGlob} from './translate.mjs'

// The name the text search looks for: the last segment of `a.b.C`, `C.m`, `C#m`, `C::m`. Null for no identifier.
export function simpleName(q) {
  const last = q.trim().split(/[.#]|::/).at(-1)
  return /^[A-Za-z_$][\w$]*$/.test(last ?? '') ? last : null
}

// The FSP request of the substitute: the name as a whole word, case-sensitive, in the scopes of the call (accio's
// forms: `dir`, `dir/`, a file, a glob, `!glob`). Returns {method, params} or {unsupported}.
export function substituteRequest(q, scopes, root, maxResults) {
  const name = simpleName(q)
  if (!name) return {unsupported: `no identifier in ${JSON.stringify(q)}`}
  // accio's scope forms as the corpus reads them (`plugins/air` is a directory, not a file of that name).
  const sc = fspScopes((scopes ?? []).map(s => accioScopeToGlob(s)), root)
  return {
    method: 'workspace/textSearch',
    params: {
      query: `\\b${escapeRegex(name)}\\b`, isRegExp: true, isCaseSensitive: true, maxResults,
      ...(sc.dirs.length ? {dirs: sc.dirs} : {}), ...(sc.includes.length ? {includes: sc.includes} : {}), ...(sc.excludes.length ? {excludes: sc.excludes} : {}),
    },
  }
}

// accio's answer against the text the agent would read. accio's hits in libraries are set apart: FSP indexes the
// checkout only, so they are neither in the text nor a fault of it. `fileRecall`: the share of the checkout files of
// accio's answer that the text holds; `missedFiles`, the others.
export function substituteScore(accioHits, textResults, rel) {
  const accioFiles = new Set(accioHits.map(h => h.file).filter(f => f && !f.startsWith('@lib/')))
  const libHits = accioHits.filter(h => h.file?.startsWith('@lib/')).length
  const textFiles = new Set(textResults.map(r => rel(r.uri)))
  const textLines = textResults.reduce((n, r) => n + (r.matches?.length ?? 0), 0)
  const missedFiles = [...accioFiles].filter(f => !textFiles.has(f))
  return {
    accioUses: accioHits.length - libHits, accioFiles: accioFiles.size, libHits,
    textLines, textFiles: textFiles.size,
    fileRecall: accioFiles.size ? (accioFiles.size - missedFiles.length) / accioFiles.size : null,
    missedFiles: missedFiles.slice(0, 5), missedCount: missedFiles.length,
  }
}
