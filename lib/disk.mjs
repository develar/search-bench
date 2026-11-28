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
