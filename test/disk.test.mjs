import {expect, test} from 'bun:test'
import {linkSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {accioPart, checkoutSize, diskParts, fspPart, partBytes, tableJob} from '../lib/disk.mjs'

test('an ACCIO_HOME splits into the checkout, the libraries and the shared files', () => {
  expect(accioPart('220c0efe39df7dfa/_-945c9b46-79066210.shard')).toBe('checkout.shard')
  expect(accioPart('220c0efe39df7dfa/plugins__1-45729774-2ac7b3c5.dense')).toBe('checkout.dense')
  expect(accioPart('220c0efe39df7dfa/_lib__0-e2952951-5db320ec.bm25')).toBe('libraries.bm25')
  expect(accioPart('220c0efe39df7dfa/_lib_jdk-openjdk-26_0_2-8c4d005c-cb7bb853.shard')).toBe('libraries.shard')
  expect(accioPart('220c0efe39df7dfa/data.mdb')).toBe('checkout.other')
  // A small repository: all libraries in one shard, of the prefix `@lib`.
  expect(accioPart('f1003f88eee563db/_lib-2f4c29db-8d4fdc22.shard')).toBe('libraries.shard')
  expect(accioPart('f1003f88eee563db/lib-2f4c29db-8d4fdc22.shard')).toBe('checkout.shard')
  expect(accioPart('f1003f88eee563db/_library_x-2f4c29db-8d4fdc22.shard')).toBe('checkout.shard')
  expect(accioPart('history/v1/93481e5d/seg-1')).toBe('shared.history')
  expect(accioPart('token-tables/data.mdb')).toBe('shared.token-tables')
  expect(accioPart('barrier')).toBe('shared.other')
})

test('an FSP data dir splits into its RocksDB stores and path tables', () => {
  expect(fspPart('shards/9e6a8cbea9578f13/rocks/000095.sst')).toBe('rocks')
  expect(fspPart('shards/9e6a8cbea9578f13/paths/0001')).toBe('paths')
  expect(fspPart('LOCK')).toBe('other')
})

test('a hard-linked file counts once, as du counts it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'disk-'))
  mkdirSync(join(dir, 'aaaaaaaaaaaaaaaa'))
  mkdirSync(join(dir, 'history'))
  writeFileSync(join(dir, 'aaaaaaaaaaaaaaaa/x-00000000-00000001.shard'), Buffer.alloc(64 * 1024))
  linkSync(join(dir, 'aaaaaaaaaaaaaaaa/x-00000000-00000001.shard'), join(dir, 'history/x'))
  writeFileSync(join(dir, 'aaaaaaaaaaaaaaaa/_lib_y-00000000-00000002.shard'), Buffer.alloc(16 * 1024))
  const parts = diskParts(dir, accioPart)
  const du = Number(Bun.spawnSync(['du', '-sk', dir]).stdout.toString().split(/\s/)[0]) * 1024
  expect(partBytes(parts)).toBe(du)
  expect(Object.keys(parts).filter(k => parts[k] > 0).sort()).toEqual(['checkout.shard', 'libraries.shard'])
})

test('the size of a checkout is its tracked files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'checkout-'))
  const git = (...a) => Bun.spawnSync(['git', ...a], {cwd: dir})
  git('init', '-q')
  writeFileSync(join(dir, 'a.kt'), 'class A\n')
  writeFileSync(join(dir, 'b.txt'), 'hello world\n')
  writeFileSync(join(dir, 'untracked.kt'), 'class U\n')
  git('add', 'a.kt', 'b.txt')
  expect(checkoutSize(dir)).toEqual({files: 2, bytes: 8 + 12})
})

test('an accio home by job: the tables placed, the bytes on disk kept', async () => {
  const {accioJobs, partBytes} = await import('../lib/disk.mjs')
  const parts = {'checkout.shard': 1100, 'checkout.bm25': 300, 'checkout.dense': 500, 'libraries.shard': 400, 'shared.history': 50, 'shared.token-tables': 20, 'shared.models': 30}
  const sizes = [
    {tier: 'project', kind: 'shard', archives: 1, payload: 1000, other: 100, tables: [{name: 'tok_postings', bytes: 600}, {name: 'occurrences.bytes', bytes: 300}]},
    {tier: 'project', kind: 'dense', archives: 1, payload: 500, other: 0, tables: [{name: 'vectors', bytes: 500}]},
  ]
  const {jobs, split, unplaced} = accioJobs({parts, sizes})
  expect(split).toBe(true)
  expect(unplaced).toEqual([])
  // shard: 700/1000 search, 300/1000 structure of 1100 on disk; bm25 has no meter here and goes to search whole.
  expect(jobs).toEqual({same: 770 + 300 + 20, structure: 330, embeddings: 530, libraries: 400, history: 50})
  expect(Object.values(jobs).reduce((a, b) => a + b, 0)).toBe(partBytes(parts))
  const unknown = accioJobs({parts, sizes: [{...sizes[0], tables: [...sizes[0].tables, {name: 'new_table', bytes: 1}]}]})
  expect(unknown.unplaced).toEqual(['shard new_table'])
  const old = accioJobs({parts})
  expect(old.split).toBe(false)
  expect(old.jobs.records).toBe(1100)
})

test('a table has the job of what reads it, its sub-tables in accio 0.52 too', () => {
  expect(tableJob('shard', 'symbols')).toBe('same')
  // The overflow of a symbol record is read with the record.
  expect(tableJob('shard', 'sym_wide')).toBe('same')
  // The supertypes, subtypes and signature users, as one table (0.51) or as its bits, rank and offsets (0.52).
  for (const t of ['supers', 'sub_runs', 'sig_runs']) {
    expect(tableJob('shard', t)).toBe('structure')
    for (const part of ['bits', 'rank', 'offsets']) expect(tableJob('shard', `${t}.${part}`)).toBe('structure')
  }
  expect(tableJob('bm25', 'anything')).toBe('same')
})
