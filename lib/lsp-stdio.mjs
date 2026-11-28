// A minimal JSON-RPC client with LSP framing (`Content-Length` headers) over the stdio of a server: fsp-server.
import {killTree} from './proc.mjs'

export class LspStdio {
  constructor({command, cwd, env}) {
    this.proc = Bun.spawn(command, {cwd, env: {...process.env, ...env}, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'})
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    this.stderr = ''
    this.stderrLines = []
    this.closed = false
    this.#readLoop()
    // Resolves when the server's stderr closes: after the exit, the last lines (a `/usr/bin/time` report) are in.
    this.stderrDone = this.#readErr()
  }

  get pid() {
    return this.proc.pid
  }

  // Calls `fn(params, at)` for every notification of `method`.
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method).push(fn)
  }

  // Resolves with the params of the first notification of `method` that `pred` accepts.
  waitNotification(method, pred = () => true, timeoutMs = 3600_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error(`no ${method} in ${timeoutMs} ms`), {timeout: true})), timeoutMs)
      this.on(method, (params, at) => {
        if (pred(params)) {
          clearTimeout(timer)
          resolve({params, at})
        }
      })
    })
  }

  async #readLoop() {
    let buf = Buffer.alloc(0)
    for await (const chunk of this.proc.stdout) {
      buf = Buffer.concat([buf, Buffer.from(chunk)])
      for (;;) {
        const sep = buf.indexOf('\r\n\r\n')
        if (sep === -1) break
        const header = buf.subarray(0, sep).toString('ascii')
        const m = /Content-Length:\s*(\d+)/i.exec(header)
        if (!m) throw new Error(`bad header: ${header}`)
        const len = Number(m[1])
        if (buf.length < sep + 4 + len) break
        const body = buf.subarray(sep + 4, sep + 4 + len).toString('utf8')
        buf = buf.subarray(sep + 4 + len)
        const at = performance.now()
        let msg
        try {
          msg = JSON.parse(body)
        }
        catch {
          continue
        }
        if (msg.id != null && msg.method == null && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          clearTimeout(p.timer)
          p.resolve({msg, at})
        }
        else if (msg.method) {
          for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params, at)
        }
      }
    }
    this.closed = true
    for (const p of this.pending.values()) p.reject(new Error(`server exited: ${this.stderr.slice(-800)}`))
  }

  async #readErr() {
    const decoder = new TextDecoder()
    let rest = ''
    for await (const chunk of this.proc.stderr) {
      const s = decoder.decode(chunk, {stream: true})
      this.stderr = (this.stderr + s).slice(-50000)
      rest += s
      let nl
      while ((nl = rest.indexOf('\n')) !== -1) {
        this.stderrLines.push({at: performance.now(), wall: Date.now(), line: rest.slice(0, nl)})
        rest = rest.slice(nl + 1)
      }
      if (this.stderrLines.length > 5000) this.stderrLines.splice(0, this.stderrLines.length - 5000)
    }
  }

  #send(obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8')
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`)
    this.proc.stdin.write(body)
    this.proc.stdin.flush()
  }

  notify(method, params) {
    this.#send({jsonrpc: '2.0', method, params})
  }

  // Resolves with {result, error, ms}. A timeout sends `$/cancelRequest` and rejects with {timeout: true}.
  request(method, params, timeoutMs = 60000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const start = performance.now()
      const timer = setTimeout(() => {
        this.pending.delete(id)
        try {
          this.notify('$/cancelRequest', {id})
        }
        catch {}
        reject(Object.assign(new Error(`timeout after ${timeoutMs} ms: ${method}`), {timeout: true}))
      }, timeoutMs)
      this.pending.set(id, {timer, reject, resolve: ({msg, at}) => resolve({result: msg.result, error: msg.error, ms: at - start})})
      this.#send({jsonrpc: '2.0', id, method, params})
    })
  }

  async initialize(params) {
    const r = await this.request('initialize', {processId: process.pid, clientInfo: {name: 'search-bench', version: '1'}, capabilities: {positionEncodings: ['utf-16']}, ...params}, 120000)
    if (r.error) throw new Error(`initialize: ${JSON.stringify(r.error)}`)
    this.notify('initialized', {})
    return r.result
  }

  async shutdown() {
    try {
      await this.request('shutdown', null, 30000)
      this.notify('exit', null)
    }
    catch {}
    const timer = setTimeout(() => killTree(this.proc.pid, 15), 30000)
    await this.proc.exited
    clearTimeout(timer)
  }

  // The server and its descendants: a server started under a wrapper (`/usr/bin/time`) is the wrapper's child.
  kill() {
    killTree(this.proc.pid, 9)
  }
}
