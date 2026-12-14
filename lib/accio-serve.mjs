// A client of `accio serve` (decision 2026-11-22-ide-serve-protocol of accio): one process per root, one JSON frame a
// line on stdin and stdout. A request is `{id, method, params}`; its answer is one final `{id, result}` or `{id, error}`;
// a frame without an id is an event, and a `chunk` frame belongs to a request still in flight. The query methods are
// the read commands of the CLI, their params the clap ids of the flags, and a result is
// `{answer: <the JSON of the command with --format json>, notes}`.

// The positional param of each query method: the values after the command on the CLI.
const POSITIONAL = {
  symbol: 'names', locate: 'queries', files: 'patterns', references: 'names', implementations: 'names', trace: 'names',
  impact: 'names', tests: 'names', context: 'query',
}
// Params that a CLI call may repeat (`--scope a --scope b`): a list in the params.
const LISTS = new Set(['scope', 'expr', 'at', 'seeds', 'given', 'paths', 'names', 'queries', 'patterns'])
// Switches: flags without a value.
const SWITCHES = new Set(['ignore_case', 'no_tests', 'files', 'only_matching', 'source_lines', 'resolved', 'loud', 'per_name'])

// The argv of a CLI call (`['locate', 'q', '--scope', 'x/', '--limit', '50']`) as a request of `accio serve`.
// Returns {method, params} or {unsupported: reason}.
export function serveRequest(argv) {
  const [method, ...rest] = argv
  const pos = POSITIONAL[method]
  if (!pos && method !== 'unused' && method !== 'modules' && method !== 'diff') return {unsupported: `no serve method for \`${method}\``}
  const params = {}
  const positional = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--') {
      positional.push(...rest.slice(i + 1))
      break
    }
    if (!a.startsWith('--')) {
      positional.push(a)
      continue
    }
    let [flag, value] = a.slice(2).split(/=(.*)/s, 2)
    const id = flag.replace(/-/g, '_')
    if (id === 'format' || id === 'plain') {
      if (value === undefined && id === 'format') i++
      continue
    }
    if (SWITCHES.has(id)) {
      params[id] = true
      continue
    }
    if (value === undefined) value = rest[++i]
    if (value === undefined) return {unsupported: `\`--${flag}\` without a value`}
    if (LISTS.has(id)) (params[id] ??= []).push(value)
    else params[id] = value
  }
  if (positional.length) {
    if (!pos) return {unsupported: `\`${method}\` takes no positional values`}
    params[pos] = pos === 'query' ? positional.join(' ') : positional
  }
  return {method, params}
}

export class AccioServe {
  constructor({accio = 'accio', cwd, env = {}}) {
    this.proc = Bun.spawn([accio, 'serve'], {cwd, env: {...process.env, GIT_OPTIONAL_LOCKS: '0', ...env}, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'})
    this.nextId = 1
    this.pending = new Map()
    this.events = []
    this.stderr = ''
    this.closed = false
    this.#readLoop()
    this.#readErr()
  }

  get pid() {
    return this.proc.pid
  }

  async #readLoop() {
    const decoder = new TextDecoder()
    let rest = ''
    for await (const chunk of this.proc.stdout) {
      rest += decoder.decode(chunk, {stream: true})
      let nl
      while ((nl = rest.indexOf('\n')) !== -1) {
        const line = rest.slice(0, nl)
        rest = rest.slice(nl + 1)
        if (!line.trim()) continue
        const at = performance.now()
        let frame
        try {
          frame = JSON.parse(line)
        }
        catch {
          continue
        }
        if (frame.id == null) {
          this.events.push({at, frame})
          continue
        }
        const p = this.pending.get(frame.id)
        if (!p) continue
        if (frame.chunk !== undefined) {
          p.chunks.push(frame.chunk)
          continue
        }
        if (frame.result === undefined && frame.error === undefined) continue
        this.pending.delete(frame.id)
        clearTimeout(p.timer)
        p.resolve({ms: at - p.t0, result: frame.result, error: frame.error, chunks: p.chunks, bytes: Buffer.byteLength(line)})
      }
    }
    this.closed = true
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(`accio serve ended: ${this.stderr.slice(-400)}`))
    }
    this.pending.clear()
  }

  async #readErr() {
    const decoder = new TextDecoder()
    for await (const chunk of this.proc.stderr) {
      this.stderr += decoder.decode(chunk, {stream: true})
      if (this.stderr.length > 200_000) this.stderr = this.stderr.slice(-100_000)
    }
  }

  // Resolves with {ms, result, error, chunks, bytes}; on a timeout sends `cancel` and rejects with `timeout: true`.
  request(method, params = {}, timeoutMs = 60_000) {
    if (this.closed) return Promise.reject(new Error('accio serve has ended'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.#send({id: this.nextId++, method: 'cancel', params: {id}})
        reject(Object.assign(new Error(`${method} timed out after ${timeoutMs} ms`), {timeout: true}))
      }, timeoutMs)
      this.pending.set(id, {resolve, reject, timer, chunks: [], t0: performance.now()})
      this.#send({id, method, params})
    })
  }

  #send(frame) {
    this.proc.stdin.write(JSON.stringify(frame) + '\n')
    this.proc.stdin.flush()
  }

  // `init`: the result names the state of the index (a root without one starts its build at `init`).
  // `reportsWrites`: the client promises a `changed` for each write of its own, so a query takes the watcher's set
  // without the strict wait, as FSP answers a request without `highWaterMark`.
  async init({client = 'search-bench', reportsWrites = false} = {}) {
    const r = await this.request('init', {level: 1, client, ...(reportsWrites ? {reports_writes: true} : {})}, 60_000)
    if (r.error) throw new Error(`accio serve init: ${JSON.stringify(r.error)}`)
    this.info = r.result
    return r.result
  }

  async close() {
    try {
      this.proc.stdin.end()
    }
    catch {}
    const t = setTimeout(() => this.proc.kill(), 10_000)
    await this.proc.exited
    clearTimeout(t)
  }

  kill() {
    this.proc.kill()
  }
}

// The answer of a query frame as the JSON the CLI prints with `--format json`, or an error.
export function serveAnswer(r) {
  if (r.error) return {error: `${r.error.code}: ${r.error.message}`, code: r.error.code}
  return {answer: r.result?.answer ?? null, notes: r.result?.notes ?? []}
}
