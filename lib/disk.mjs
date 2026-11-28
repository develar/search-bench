// What an index directory holds, by part, and the size of the source it indexes: the index on disk as a share of
// the source rather than a bare total, and accio's libraries apart from the checkout.
import {lstatSync, readdirSync} from 'node:fs'
import {extname, join} from 'node:path'

// The allocated bytes of every file under `dir` by the part `classify(relativePath)` names, each inode once (accio
// hard-links shards between homes and generations), as `du` counts them; a linked inode counts to the part of its
// first path in name order, so the split does not depend on the order of `readdir`.
export function diskParts(dir, classify) {
  const parts = {}
  const seen = new Set()
  const walk = rel => {
    let entries
    try {
      entries = readdirSync(join(dir, rel), {withFileTypes: true}).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
    }
    catch {
      return
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        walk(r)
        continue
      }
      let st
      try {
        st = lstatSync(join(dir, r))
      }
      catch {
        continue
      }
      const key = `${st.dev}:${st.ino}`
      if (seen.has(key)) continue
      seen.add(key)
      const part = classify(r)
      parts[part] = (parts[part] ?? 0) + st.blocks * 512
    }
  }
  walk('')
  return parts
}

// An ACCIO_HOME: each index directory (16 hex digits, one per root) holds the shards of the checkout and of the
// libraries; each shard has its records (`.shard`), its BM25 documents (`.bm25`) and its embedded rows (`.dense`),
// in files named `<prefix>-<hash>-<hash>.<kind>`, the prefix being the shard's path prefix with `/` and `@` as `_`. A
// library shard's prefix is `@lib` (all libraries in one shard: `_lib`) or below it (`@lib/<group>`: `_lib_<group>`).
// The rest of the home is shared by every root: the commit history corpus, the token tables, the embedding model,
// the store of generations.
export function accioPart(rel) {
  const [top, ...rest] = rel.split('/')
  if (/^[0-9a-f]{16}$/.test(top) && rest.length) {
    const name = rest.at(-1)
    const prefix = /^(.*)-[0-9a-f]{8}-[0-9a-f]{8}\.[a-z0-9]+$/.exec(name)?.[1]
    const owner = prefix === '_lib' || prefix?.startsWith('_lib_') ? 'libraries' : 'checkout'
    const ext = extname(name).slice(1)
    return `${owner}.${['shard', 'bm25', 'dense'].includes(ext) ? ext : 'other'}`
  }
  return `shared.${['history', 'token-tables', 'models', 'store'].includes(top) ? top : 'other'}`
}

// An FSP_DATA_DIR: per search folder a shard with its path table (`paths`) and its RocksDB store (`rocks`).
export function fspPart(rel) {
  const m = /^shards\/[^/]+\/([^/]+)\//.exec(rel)
  return m && ['paths', 'rocks'].includes(m[1]) ? m[1] : 'other'
}

// The sum of the parts whose name begins with `prefix` (`checkout`, `libraries`, `shared`), all parts without one.
export const partBytes = (parts, prefix = '') => Object.entries(parts ?? {}).filter(([k]) => k.startsWith(prefix)).reduce((a, [, b]) => a + b, 0)

// The tracked files of a checkout and their bytes: the common measure of the source both tools index (each also
// skips some and accio adds untracked files; their own counts are in their records).
export function checkoutSize(dir) {
  const out = Bun.spawnSync(['git', 'ls-files', '-z'], {cwd: dir, env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}, maxBuffer: 2 ** 30}).stdout.toString()
  let files = 0
  let bytes = 0
  for (const f of out.split('\0')) {
    if (!f) continue
    try {
      const st = lstatSync(join(dir, f))
      if (!st.isFile()) continue
      files++
      bytes += st.size
    }
    catch {}
  }
  return {files, bytes}
}

// What each byte of an accio home is for, the order the page draws them: `same` is what FSP also does (text, regex,
// file and symbol search over the checkout, BM25, and the token tables that keep text search whole); the rest is what
// FSP has no request for. A table of `accio stats --sizes` names its job here; a table without one is reported by
// step 15, so a new table of the format is placed by a person, not guessed.
export const JOBS = ['same', 'structure', 'embeddings', 'libraries', 'history']
const SEARCH = [
  'prefix', 'files', 'files.path', 'names', 'symbols', 'sym_ends', 'sym_blocks', 'marks', 'spellings', 'name_offsets', 'name_postings',
  'name_slots', 'lower_fst', 'lower_offsets', 'lower_postings', 'tok_bytes', 'tok_case', 'tok_starts', 'tok_prefix', 'tok_offsets',
  'tok_postings', 'tok_lower_bytes', 'tok_lower_order',
]
const STRUCTURE = [
  'files.imports', 'files.aliases', 'import_strings', 'import_extras', 'value_classes', 'rust_visibilities', 'supers', 'sym_supers_offsets',
  'sym_supers', 'sub_runs', 'sub_offsets', 'sub_postings', 'sym_sig_offsets', 'sym_sig_counts', 'sym_sig_blocks', 'sym_sig_long', 'sym_sig',
  'sig_runs', 'sig_offsets', 'sig_postings', 'facts.files', 'facts.offsets', 'facts.bytes', 'occurrences.files', 'occurrences.offsets',
  'occurrences.bytes',
]
export function tableJob(kind, name) {
  if (kind === 'bm25') return 'same'
  if (kind === 'dense') return 'embeddings'
  if (SEARCH.includes(name)) return 'same'
  if (STRUCTURE.includes(name)) return 'structure'
  return null
}

// The bytes on disk of an accio build record by job, summing to its parts: each project archive kind's files split
// in the proportions of its tables (`sizes`; the remainder of a payload, root structs and padding, and the files'
// headers go with them), the libraries and the shared directories whole. Without `sizes` the checkout's records
// stay one `records` entry (search and structure together). `unplaced` lists the tables without a job.
export function accioJobs(r) {
  const p = r.parts ?? {}
  const out = Object.fromEntries(JOBS.map(j => [j, 0]))
  const unplaced = []
  const meter = kind => r.sizes?.find(g => g.tier === 'project' && g.kind === kind)
  for (const kind of ['shard', 'bm25', 'dense']) {
    const disk = p[`checkout.${kind}`] ?? 0
    const g = meter(kind)
    if (!g || !g.payload) {
      if (kind === 'shard') out.records = disk
      else out[kind === 'bm25' ? 'same' : 'embeddings'] += disk
      continue
    }
    const by = {}
    for (const t of g.tables) {
      const job = tableJob(kind, t.name)
      if (!job) {
        if (t.bytes > 0) unplaced.push(`${kind} ${t.name}`)
        continue
      }
      by[job] = (by[job] ?? 0) + t.bytes
    }
    // The payload's remainder (and any unplaced table) with what the kind mostly is: search for the records.
    const placed = Object.values(by).reduce((a, b) => a + b, 0)
    const home = kind === 'dense' ? 'embeddings' : 'same'
    by[home] = (by[home] ?? 0) + (g.payload - placed)
    for (const [job, b] of Object.entries(by)) out[job] += (b / g.payload) * disk
  }
  out.same += (p['checkout.other'] ?? 0) + (p['shared.token-tables'] ?? 0) + (p['shared.store'] ?? 0) + (p['shared.other'] ?? 0)
  out.embeddings += p['shared.models'] ?? 0
  out.history += p['shared.history'] ?? 0
  out.libraries += partBytes(p, 'libraries')
  return {jobs: out, split: !('records' in out), unplaced}
}
