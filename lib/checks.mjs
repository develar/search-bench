// The self-checks of the FSP × accio data: each takes the loaded data and returns the violations, as strings; an
// empty list passes. `15-check.mjs` loads the files and runs them; the tests run them on small fixtures.
import {median} from './stats.mjs'
import {accioJobs, jobTables, partBytes} from './disk.mjs'
import {isFspArm} from './arms.mjs'

export const OUTCOMES = new Set(['ok', 'cut', 'partial', 'unsupported', 'error', 'timeout', 'unparsed'])
export const GRADED_KINDS = ['text', 'regex', 'file', 'symbol']
export const BUILD_PHASES = ['accio-cold', 'accio-noop', 'accio-second', 'fsp-cold', 'fsp-hot', 'fsp-second', 'fsp-resident', 'accio-resident']
// The phases of `accio fsp`, required when the run had the arm.
export const ACCIO_FSP_PHASES = ['accio-fsp-cold', 'accio-fsp-hot', 'accio-fsp-second', 'accio-fsp-resident']

// Every query of the graded kinds has a grading record per tool with a known outcome, and `reps` timed runs unless the
// tool could not run it.
export function checkRuns({corpus, runs, tools, reps}) {
  const v = []
  const by = new Map()
  for (const r of runs) {
    if (!r.tool) continue
    const k = `${r.qid} ${r.tool}`
    if (!by.has(k)) by.set(k, [])
    by.get(k).push(r)
  }
  for (const e of corpus.filter(e => GRADED_KINDS.includes(e.kind))) {
    for (const tool of tools) {
      const rs = by.get(`${e.qid} ${tool}`) ?? []
      const grade = rs.filter(r => r.pass === 'grade')
      if (grade.length !== 1) {
        v.push(`${e.qid} ${tool}: ${grade.length} grading records, want 1`)
        continue
      }
      if (!OUTCOMES.has(grade[0].outcome)) v.push(`${e.qid} ${tool}: unknown outcome ${grade[0].outcome}`)
      if (['unsupported', 'error'].includes(grade[0].outcome)) continue
      const timed = rs.filter(r => r.pass === 'timed').length
      if (timed !== reps) v.push(`${e.qid} ${tool}: ${timed} timed runs, want ${reps}`)
    }
  }
  return v
}

// The checkout did not move during the run, and every tool served a ready index.
export function checkMeta(meta) {
  const v = []
  if (meta.drifted?.length) v.push(`run-meta: ${meta.drifted.length} files changed during the run (${meta.drifted.slice(0, 3).join(', ')})`)
  if (!meta.headAtEnd) v.push('run-meta: no headAtEnd, the run did not finish')
  else if (meta.head !== meta.headAtEnd) v.push(`run-meta: HEAD moved from ${meta.head} to ${meta.headAtEnd}`)
  if (meta.dirtyFiles) v.push(`run-meta: ${meta.dirtyFiles} tracked files were modified at the start`)
  if (!meta.accioVersion) v.push('run-meta: no accio version')
  if (meta.tools?.includes('fsp')) {
    if (!meta.fspVersion) v.push('run-meta: no fsp-server version')
    const f = meta.fspStatus?.folders?.[0]
    if (f?.state !== 'ready') v.push(`run-meta: the FSP folder was ${f?.state ?? 'unknown'} at the start`)
  }
  for (const [arm, m] of Object.entries(meta.fspArms ?? {})) {
    if (!m.version) v.push(`run-meta: no ${arm} version`)
    const f = m.status?.folders?.[0]
    if (f?.state !== 'ready') v.push(`run-meta: the ${arm} folder was ${f?.state ?? 'unknown'} at the start`)
  }
  return v
}

// `accio serve` answers what the CLI answers: the same files (and lines) in the grading pass.
export function checkServeEqualsCli(runs) {
  const v = []
  const grade = new Map()
  for (const r of runs) if (r.pass === 'grade' && (r.tool === 'accio' || r.tool === 'accio-serve')) grade.set(`${r.qid} ${r.tool}`, r)
  const key = h => `${h.file}:${h.line ?? ''}`
  for (const [k, cli] of grade) {
    if (!k.endsWith(' accio')) continue
    const qid = k.split(' ')[0]
    const srv = grade.get(`${qid} accio-serve`)
    if (!srv) continue
    if (cli.outcome !== srv.outcome) {
      v.push(`${qid}: accio ${cli.outcome}, accio-serve ${srv.outcome}`)
      continue
    }
    const a = new Set((cli.hits ?? []).map(key))
    const b = new Set((srv.hits ?? []).map(key))
    const onlyCli = [...a].filter(x => !b.has(x))
    const onlySrv = [...b].filter(x => !a.has(x))
    if (onlyCli.length || onlySrv.length) v.push(`${qid}: accio and accio-serve differ: ${onlyCli.length} hits only in the CLI (${onlyCli.slice(0, 2).join(', ')}), ${onlySrv.length} only in serve (${onlySrv.slice(0, 2).join(', ')})`)
  }
  return v
}

export function checkBuild(build, {required = BUILD_PHASES} = {}) {
  const v = []
  for (const ph of required) if (!build[ph]) v.push(`build: no phase ${ph}`)
  for (const [ph, r] of Object.entries(build)) {
    if (r.killed) v.push(`build ${ph}: killed (${r.killed})`)
    // A build is measured from a warm checkout and under `/usr/bin/time -l`, for both tools (7-build.mjs).
    if ((r.tool === 'accio' && r.wallMs != null) || (isFspArm(r.tool) && r.initMs != null)) {
      if (!(r.warm?.files > 0)) v.push(`build ${ph}: the checkout was not read before the build`)
      if (r.userS == null || r.sysS == null) v.push(`build ${ph}: no CPU time from /usr/bin/time`)
    }
    if (r.tool === 'accio' && r.wallMs != null) {
      if (r.exit !== 0) v.push(`build ${ph}: accio index exit ${r.exit}`)
      if (!(r.homeBytes > 0)) v.push(`build ${ph}: no bytes on disk`)
      if (!(r.peakTreeRssKb > 0)) v.push(`build ${ph}: no memory samples`)
    }
    if (isFspArm(r.tool) && r.initMs != null) {
      if (r.symbolsReadyMs == null) v.push(`build ${ph}: the ${r.tool} index never became ready`)
      if (!(r.dataDirBytes > 0)) v.push(`build ${ph}: no bytes on disk`)
      if (!(r.peakTreeRssKb > 0)) v.push(`build ${ph}: no memory samples`)
    }
    if (ph.endsWith('-resident') && !(r.one?.rssKb > 0 && r.two?.rssKb >= r.one.rssKb)) v.push(`build ${ph}: resident memory missing or two worktrees below one`)
    if (r.parts) v.push(...checkParts(ph, r))
  }
  return v
}

// The parts of an index on disk add up to what `du` counted, the checkout has a size, and the libraries are there
// exactly when the build took them: a cold build with them, never one under ACCIO_NO_LIBS.
function checkParts(ph, r) {
  const v = []
  const sum = partBytes(r.parts)
  const du = r.homeBytes ?? r.dataDirBytes
  if (!(du > 0) || Math.abs(sum - du) > 0.01 * du) v.push(`build ${ph}: the parts sum to ${sum} bytes, du counted ${du}`)
  if (!(r.checkout?.bytes > 0 && r.checkout?.files > 0)) v.push(`build ${ph}: no size of the checkout`)
  if (r.tool === 'accio') {
    if (!(partBytes(r.parts, 'checkout.shard') > 0)) v.push(`build ${ph}: no shard of the checkout among the parts`)
    const libs = partBytes(r.parts, 'libraries')
    // accio's own `accio-intrinsic` (the intrinsic classes of a language, e.g. Java's array members) is indexed with
    // the tier off as well (accio decision 2026-12-13-array-members-intrinsic-class): no library of the build.
    const named = (/^libraries\s+(.*)$/m.exec(r.stats ?? '')?.[1] ?? '').split(/[\s,]+/).filter(x => x && x !== '-')
    const intrinsicOnly = named.length > 0 && named.every(x => x === 'accio-intrinsic')
    if (r.env?.ACCIO_NO_LIBS && libs > 0 && !intrinsicOnly) v.push(`build ${ph}: ${libs} bytes of library shards under ACCIO_NO_LIBS`)
    // `stats` names the libraries it indexed on its `libraries` line (`libraries -` or none without them).
    const listed = /^libraries\s+(?!-\s*$)\S/m.test(r.stats ?? '')
    if (ph === 'accio-cold' && listed && !(libs > 0)) v.push(`build ${ph}: \`stats\` lists libraries, but no library shard is among the parts`)
    if (r.sizes && ph.startsWith('accio-cold')) v.push(...checkSizes(ph, r))
  }
  return v
}

// accio's own meter (`stats --sizes`) against the files on disk, after a cold build (one root in the home): each tier
// and kind's payload fits its files (`project` the checkout's, `library` the `_lib_*` ones), and what the files hold
// beyond it, a 32-byte header and the rounding to the allocation block, is small. A miss here means a library shard
// classified as the checkout's, or the reverse.
function checkSizes(ph, r) {
  const v = []
  const owner = {project: 'checkout', library: 'libraries'}
  for (const g of r.sizes) {
    const disk = r.parts[`${owner[g.tier]}.${g.kind}`] ?? 0
    const slack = g.archives * 8192 + 0.005 * disk
    if (g.payload > disk || disk - g.payload > slack) v.push(`build ${ph}: accio counts ${g.payload} bytes of ${g.tier} ${g.kind} in ${g.archives} archives, the files hold ${disk}`)
    const tables = g.tables.reduce((a, t) => a + t.bytes, 0)
    if (tables + g.other !== g.payload) v.push(`build ${ph}: the tables of ${g.tier} ${g.kind} and other sum to ${tables + g.other}, the payload is ${g.payload}`)
  }
  // Every table of the meter has a job (lib/disk.mjs JOBS), so the page's split of the index is whole.
  for (const t of accioJobs(r).unplaced) v.push(`build ${ph}: the table ${t} has no job in lib/disk.mjs; place it in SEARCH or STRUCTURE`)
  // The reverse: files of a kind accio does not count (a side file it does not open, a stale generation).
  for (const [tier, part] of Object.entries(owner)) {
    for (const kind of ['shard', 'bm25', 'dense']) {
      const disk = r.parts[`${part}.${kind}`] ?? 0
      if (disk > 2 ** 20 && !r.sizes.some(g => g.tier === tier && g.kind === kind)) v.push(`build ${ph}: ${disk} bytes of ${tier} ${kind} files that accio does not count`)
    }
  }
  return v
}

export function checkCoverage(cov) {
  const v = []
  const sum = cov.rows.reduce((a, r) => a + r.calls, 0)
  if (sum !== cov.total) v.push(`coverage: the rows sum to ${sum}, total ${cov.total}`)
  if (cov.covered > cov.total) v.push(`coverage: ${cov.covered} covered of ${cov.total}`)
  if (cov.library && cov.library.firstTotal > cov.library.anyTotal) v.push('coverage: more calls with a library first hit than with any library hit')
  return v
}

// Every file that names a version names the same one.
export function checkVersions(named) {
  const v = []
  for (const tool of ['accio', 'fsp']) {
    const seen = named.filter(n => n[tool]).map(n => [n.file, n[tool]])
    const distinct = new Set(seen.map(([, x]) => x))
    if (distinct.size > 1) v.push(`versions: ${tool} differs between ${seen.map(([f, x]) => `${f} (${x})`).join(', ')}`)
  }
  return v
}

export function checkFresh(fresh) {
  const v = []
  if (fresh.headAtEnd !== fresh.head) v.push(`fresh: HEAD ${fresh.headAtEnd}, started at ${fresh.head}`)
  if (fresh.dirtyAtEnd?.length) v.push(`fresh: the checkout is dirty after the step: ${fresh.dirtyAtEnd.slice(0, 3).join(', ')}`)
  for (const r of fresh.runs ?? []) {
    const probes = r.scenario === 'move' ? r.legs.flatMap(l => l.probes) : r.probes
    for (const p of probes) if (p.correctAtMs == null && !p.stale) v.push(`fresh ${r.scenario} ${r.tool}: probe ${p.kind} ${p.q} has neither a time nor a stale mark`)
    // A move's times run from the end of `git checkout`; its own time is apart, and the page shows both.
    if (r.scenario === 'move') for (const l of r.legs) if (!(l.checkoutMs >= 0)) v.push(`fresh move ${r.tool}: the leg to ${l.to} has no checkout time`)
  }
  return v
}

export function checkStructure(structure) {
  const v = []
  for (const p of structure) {
    if (!p.truth?.length) v.push(`structure ${p.kind} ${p.name}: no declaration line, the probe proves nothing`)
    if (p.accio?.found == null || p.fspSymbol?.found == null) v.push(`structure ${p.kind} ${p.name}: an answer is missing`)
  }
  return v
}

// The numbers the page shows (`report/compare-fsp.numbers.json`, written by step 8) against the raw data: the build
// durations from the phases, the medians from the timed runs, the counts from the grading pass.
export function checkNumbers({numbers, build, runs, grades, structure}) {
  const v = []
  const row = label => numbers.find(r => r.label === label)
  const near = (a, b) => a === b || (a != null && b != null && Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b)))
  const want = (label, side, value) => {
    const r = row(label)
    if (!r) return v.push(`numbers: no row ${label}`)
    if (!near(r[side], value)) v.push(`numbers: ${label} ${side} shows ${r[side]}, the data says ${value}`)
  }
  const readyMs = r => r?.indexReady?.[0]?.elapsedMs ?? r?.folderReadyMs
  want('Cold build', 'a', build['accio-cold']?.wallMs / 1000)
  want('Cold build', 'f', readyMs(build['fsp-cold']) / 1000)
  want('Whole index on disk', 'a', build['accio-cold']?.homeBytes)
  want('Whole index on disk', 'f', build['fsp-cold']?.dataDirBytes)
  // The median of a kind: per query the median of its timed runs, then the median over the queries both tools ran.
  const timed = new Map()
  for (const r of runs) if (r.pass === 'timed') {
    const k = `${r.qid} ${r.tool}`
    if (!timed.has(k)) timed.set(k, [])
    timed.get(k).push(r.ms)
  }
  const bad = r => !r || ['unsupported', 'error'].includes(r.outcome)
  const gradeOf = new Map(runs.filter(r => r.pass === 'grade').map(r => [`${r.qid} ${r.tool}`, r]))
  const LABEL = {text: 'Text', regex: 'Regex', file: 'File name', symbol: 'Symbol'}
  for (const kind of GRADED_KINDS) {
    const qids = grades.filter(g => g.kind === kind).map(g => g.qid).filter(q => timed.has(`${q} accio`) && timed.has(`${q} fsp`) && !bad(gradeOf.get(`${q} accio`)) && !bad(gradeOf.get(`${q} fsp`)))
    for (const [tool, side] of [['accio', 'a'], ['fsp', 'f']]) {
      const m = median(qids.map(q => median(timed.get(`${q} ${tool}`))))
      const r = row(LABEL[kind])
      if (r && m != null && Math.abs(r[side] - m) > 0.05 * m) v.push(`numbers: ${LABEL[kind]} ${side} shows ${r[side].toFixed(1)} ms, the timed runs say ${m.toFixed(1)} ms`)
    }
  }
  const ran = tool => grades.filter(g => g.tools?.accio && g.tools?.fsp).filter(g => !['unsupported', 'error'].includes(gradeOf.get(`${g.qid} ${tool}`)?.outcome)).length
  want('Queries it could run', 'a', ran('accio'))
  want('Queries it could run', 'f', ran('fsp'))
  // The part of accio's index that does FSP's job (lib/disk.mjs: the same job, and the checkout's records without a
  // meter) and its share of the source, from the parts and the meter.
  const AC = build['accio-cold']
  const FC = build['fsp-cold']
  if (AC?.parts && FC?.parts && row('Same job on disk')) {
    const src = (AC.checkout ?? FC.checkout).bytes
    const same = jobTables(AC).rows.filter(x => x.job === 'same' || x.job === 'records').reduce((a, x) => a + x.bytes, 0)
    want('Same job on disk', 'a', same)
    want('Same job on disk', 'f', partBytes(FC.parts))
    want('Share of the source', 'a', same / src)
    want('Share of the source', 'f', partBytes(FC.parts) / src)
  }
  if (structure) {
    want('Declarations outside code found', 'a', structure.filter(p => p.accio.found).length)
    want('Declarations outside code found', 'f', structure.filter(p => p.fspSymbol.found).length)
  }
  return v
}

// What the agent does with FSP instead (step 14, `substitutes`): every sampled kind was asked, and no text search failed.
export function checkSubstitutes(caps) {
  const v = []
  if (!caps.substituteMeta) return ['capabilities: no substitutes; step 14 ran without --fsp']
  for (const [kind, m] of Object.entries(caps.substituteMeta.kinds)) if (!(m.asked > 0)) v.push(`substitutes ${kind}: no call asked (${m.noLongerAnswered} no longer answered, ${m.noForm} with no text form)`)
  for (const r of caps.substitutes ?? []) {
    if (r.text.error) v.push(`substitutes ${r.kind} ${r.q}: FSP error ${r.text.error}`)
    if (r.accioFiles > 0 && r.fileRecall == null) v.push(`substitutes ${r.kind} ${r.q}: no file recall`)
  }
  return v
}
