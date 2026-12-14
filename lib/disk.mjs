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
  'name_slots', 'sym_wide', 'lower_fst', 'lower_offsets', 'lower_postings', 'tok_bytes', 'tok_case', 'tok_starts', 'tok_prefix', 'tok_offsets',
  'tok_postings', 'tok_lower_bytes', 'tok_lower_order',
  // the filter of adjacent words a phrase of text search narrows by
  'pairs.files', 'pairs.offsets', 'pairs.bytes',
  // the declarations an item macro's expansion writes: records of symbol search, their text and order
  'expanded', 'expanded_runs', 'expansion_texts', 'expansion_order',
]
const STRUCTURE = [
  'files.imports', 'files.aliases', 'import_strings', 'import_extras', 'value_classes', 'rust_visibilities', 'supers', 'sym_supers_offsets',
  'supers.bits', 'supers.rank', 'supers.offsets', 'sub_runs.bits', 'sub_runs.rank', 'sub_runs.offsets', 'sig_runs.bits', 'sig_runs.rank', 'sig_runs.offsets',
  'sym_supers', 'sub_runs', 'sub_offsets', 'sub_postings', 'sym_sig_offsets', 'sym_sig_counts', 'sym_sig_blocks', 'sym_sig_long', 'sym_sig',
  'sig_runs', 'sig_offsets', 'sig_postings', 'facts.files', 'facts.offsets', 'facts.bytes', 'occurrences.files', 'occurrences.offsets',
  'occurrences.bytes',
  // argument counts, the importers of a name, the names Java writes for a declaration, the filter of a file's uses
  'arities', 'arity_wide', 'import_keys', 'import_ends', 'import_files', 'jvm_runs.bits', 'jvm_runs.rank', 'jvm_runs.offsets',
  'jvm_postings', 'uses.files', 'uses.offsets', 'uses.bytes',
]
export function tableJob(kind, name) {
  if (kind === 'bm25') return 'same'
  if (kind === 'dense') return 'embeddings'
  if (SEARCH.includes(name)) return 'same'
  if (STRUCTURE.includes(name)) return 'structure'
  return null
}

// Every byte on disk of an accio build record as a row `{job, archive, table, bytes}`: each archive kind's files split
// in the proportions of its tables (`sizes`; the payload's remainder, root structs and padding, and the files'
// headers take one row), the shared directories whole. Without a meter of a kind its files are one row, the checkout's
// records under `records` (search and structure together). `unplaced` lists the tables without a job, kept with the
// kind's main job.
export function jobTables(r) {
  const p = r.parts ?? {}
  const rows = []
  const unplaced = []
  for (const [tier, part] of [['project', 'checkout'], ['library', 'libraries']]) {
    for (const kind of ['shard', 'bm25', 'dense']) {
      const disk = p[`${part}.${kind}`] ?? 0
      if (!disk) continue
      const archive = `${tier} ${kind}`
      const main = tier === 'library' ? 'libraries' : kind === 'dense' ? 'embeddings' : 'same'
      const g = r.sizes?.find(x => x.tier === tier && x.kind === kind)
      if (!g || !g.payload) {
        rows.push({job: tier === 'project' && kind === 'shard' ? 'records' : main, archive, table: 'every table (no meter)', bytes: disk})
        continue
      }
      const scale = disk / g.payload
      let placed = 0
      for (const t of g.tables) {
        if (!(t.bytes > 0)) continue
        let job = tier === 'library' ? 'libraries' : tableJob(kind, t.name)
        if (!job) {
          unplaced.push(`${kind} ${t.name}`)
          job = main
        }
        rows.push({job, archive, table: t.name, bytes: t.bytes * scale})
        placed += t.bytes
      }
      rows.push({job: main, archive, table: 'root structs, pointers, padding, file headers', bytes: disk - placed * scale})
    }
  }
  const shared = [['checkout.other', 'same', 'index directory', 'metadata and status files'], ['shared.token-tables', 'same', 'home', 'token tables of the files the index leaves out'],
    ['shared.store', 'same', 'home', 'store of generations'], ['shared.other', 'same', 'home', 'other files'], ['shared.models', 'embeddings', 'home', 'embedding model'],
    ['shared.history', 'history', 'home', 'commit history corpus']]
  for (const [key, job, archive, table] of shared) if (p[key]) rows.push({job, archive, table, bytes: p[key]})
  return {rows, unplaced}
}

// The bytes on disk of an accio build record by job, summing to its parts (`jobTables`); `split` is false when the
// checkout's records have no meter and stay one `records` entry.
export function accioJobs(r) {
  const {rows, unplaced} = jobTables(r)
  const jobs = Object.fromEntries(JOBS.map(j => [j, 0]))
  for (const x of rows) jobs[x.job] = (jobs[x.job] ?? 0) + x.bytes
  return {jobs, split: !('records' in jobs), unplaced}
}
