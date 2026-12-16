// The arms that speak FSP (file-search-protocol over stdio): the reference `fsp-server` and `accio fsp`. Both take the
// same requests (lib/fsp.mjs `fspRequest`) and are read by the same code (`fspOutcome`), so a difference between them is
// the engine's; `accio-fsp` against `accio-serve` is the cost of the adapter over one engine.
//
// `fsp` keeps its persistent store in `FSP_DATA_DIR`; `accio-fsp` its index in `ACCIO_HOME`, a home of its own
// (`accio-home-fsp` beside the CLI's), so its cold build is measured through the protocol as FSP's is, and the CLI's
// watchers never warm it. Neither sets `ACCIO_WATCH_FROM`: the accio arms run with accio's default.
export const FSP_ARMS = ['fsp', 'accio-fsp']
export const isFspArm = t => FSP_ARMS.includes(t)

// The label of an arm in the tables.
export const ARM_LABEL = {fsp: 'FSP (fsp-server)', 'accio-fsp': 'accio fsp', 'accio-serve': 'accio serve', accio: 'accio CLI'}

// The process of an FSP arm: {command, env, store}, `store` the directory its index lives in (for `du`).
// `opts` holds `fsp` and `fsp-data` (the reference server) and `accio` and `accio-fsp-home` (accio's).
export function fspLauncher(arm, opts, {wrap = []} = {}) {
  if (arm === 'fsp') {
    if (!opts.fsp || !opts['fsp-data']) throw new Error('the fsp arm needs --fsp <fsp-server> and --fsp-data <FSP_DATA_DIR>')
    return {command: [...wrap, opts.fsp], env: {FSP_DATA_DIR: opts['fsp-data']}, store: opts['fsp-data']}
  }
  if (arm === 'accio-fsp') {
    const home = opts['accio-fsp-home']
    if (!home) throw new Error('the accio-fsp arm needs --accio-fsp-home <ACCIO_HOME of the arm>')
    return {command: [...wrap, opts.accio ?? 'accio', 'fsp'], env: {ACCIO_HOME: home}, store: home}
  }
  throw new Error(`${arm} is no FSP arm (${FSP_ARMS.join(', ')})`)
}

// The version line of an arm's binary.
export function armVersion(arm, opts) {
  const cmd = arm === 'fsp' ? [opts.fsp, '--version'] : [opts.accio ?? 'accio', '--version']
  return Bun.spawnSync(cmd).stdout.toString().trim()
}
