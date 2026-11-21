/**
 * aegis budget router: an OpenAI-compatible proxy that dsh (or anything else) talks to instead
 * of a provider. It holds the API keys, so a sandboxed fixer never sees them.
 *
 *   POST /run/<runId>/v1/chat/completions   one agent run; sticks to one upstream while it has budget
 *   POST /v1/chat/completions               run id "default"
 *   GET  /v1/models                         the single virtual model "aegis-auto"
 *   GET  /stats                             pools, sticky choices, totals
 *
 * Upstream choice: the run's sticky upstream if its pools have room, else the next in the chain.
 * A 429/5xx before any byte is streamed cools that upstream's pools and falls through to the next.
 * When every upstream is only minute-limited, the router waits (up to maxWaitMs) instead of failing.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { SecretScanner } from '../common/secrets.js'
import { estimateTokens, Ledger, type PoolLimits } from './budget.js'

export interface Upstream {
  id: string
  baseURL: string
  keyEnv: string
  model: string
  pools: string[]
  maxTokens?: number
}

export interface RouterConfig {
  host?: string
  port?: number
  pools: Record<string, PoolLimits>
  chain: Upstream[]
  reserveFraction?: number
  maxWaitMs?: number
  usageLog?: string
  ledgerFile?: string
  env?: Record<string, string | undefined>
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** File of canary strings, one per line; re-read when it changes. Requests containing one are blocked. */
  canaryFile?: string
  /** Block requests that contain a provider key or a token-shaped string (default true). */
  scanRequests?: boolean
}

export interface UsageRow {
  at: string
  run: string
  upstream: string
  model: string
  status: number
  prompt_tokens: number
  completion_tokens: number
  ms: number
  fallback_from?: string
  error?: string
}

export class BudgetRouter {
  ledger: Ledger
  sticky = new Map<string, string>()
  totals = { requests: 0, prompt_tokens: 0, completion_tokens: 0, fallbacks: 0, refused: 0, blocked: 0 }
  private canaryMtime = -1
  private scanner = new SecretScanner()
  private server?: Server
  private f: typeof fetch
  private env: Record<string, string | undefined>
  private sleep: (ms: number) => Promise<void>

  constructor(public cfg: RouterConfig) {
    this.ledger = new Ledger(cfg.pools, cfg.reserveFraction ?? 0, cfg.now)
    this.f = cfg.fetch ?? fetch
    this.env = cfg.env ?? process.env
    this.sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    if (cfg.ledgerFile) {
      try {
        this.ledger.state = JSON.parse(readFileSync(cfg.ledgerFile, 'utf8'))
      } catch { /* first run */ }
    }
    for (const u of cfg.chain) for (const p of u.pools) if (!cfg.pools[p]) throw new Error(`upstream ${u.id}: unknown pool ${p}`)
    this.rebuildScanner([])
  }

  private rebuildScanner(canaries: string[]): void {
    this.scanner = new SecretScanner()
      .addValues(Object.fromEntries(this.cfg.chain.map((u) => [u.keyEnv, this.env[u.keyEnv]])))
      .addCanaries(canaries)
  }

  private refreshCanaries(): void {
    if (!this.cfg.canaryFile) return
    let mtime = 0
    try { mtime = statSync(this.cfg.canaryFile).mtimeMs } catch { mtime = 0 }
    if (mtime === this.canaryMtime) return
    this.canaryMtime = mtime
    let lines: string[] = []
    try { lines = readFileSync(this.cfg.canaryFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean) } catch { /* none yet */ }
    this.rebuildScanner(lines)
  }

  private persist(): void {
    if (!this.cfg.ledgerFile) return
    mkdirSync(dirname(this.cfg.ledgerFile), { recursive: true })
    writeFileSync(this.cfg.ledgerFile, JSON.stringify(this.ledger.state))
  }

  private log(row: UsageRow): void {
    if (!this.cfg.usageLog) return
    mkdirSync(dirname(this.cfg.usageLog), { recursive: true })
    appendFileSync(this.cfg.usageLog, JSON.stringify(row) + '\n')
  }

  /** Upstreams to try, sticky first, skipping any without a key. */
  private candidates(run: string): Upstream[] {
    const usable = this.cfg.chain.filter((u) => this.env[u.keyEnv])
    const s = usable.find((u) => u.id === this.sticky.get(run))
    return s ? [s, ...usable.filter((u) => u !== s)] : usable
  }

  /** Pick the first candidate with room now; if all are only minute-limited, wait for the soonest. */
  async choose(run: string, est: number, exclude: Set<string>): Promise<Upstream | undefined> {
    const deadline = Date.now() + (this.cfg.maxWaitMs ?? 90_000)
    for (;;) {
      let soonest: { u: Upstream; wait: number } | undefined
      for (const u of this.candidates(run)) {
        if (exclude.has(u.id)) continue
        const w = this.ledger.waitMs(u.pools, est)
        if (w === 0) return u
        if (w !== Infinity && (!soonest || w < soonest.wait)) soonest = { u, wait: w }
      }
      if (!soonest || Date.now() + soonest.wait > deadline) return undefined
      await this.sleep(Math.min(soonest.wait + 250, 65_000))
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://router')
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      return json(res, 200, { object: 'list', data: [{ id: 'aegis-auto', object: 'model', owned_by: 'aegis' }] })
    }
    if (req.method === 'GET' && url.pathname === '/stats') {
      return json(res, 200, { totals: this.totals, sticky: Object.fromEntries(this.sticky), pools: this.ledger.snapshot() })
    }
    const m = url.pathname.match(/^(?:\/run\/([\w.-]+))?\/v1\/chat\/completions$/)
    if (req.method !== 'POST' || !m) return json(res, 404, { error: { message: 'not found' } })
    const run = m[1] ?? 'default'
    const raw = await readBody(req)
    if (this.cfg.scanRequests !== false) {
      this.refreshCanaries()
      const hits = this.scanner.scan(raw)
      if (hits.length) {
        // The fixer's only way out is through here: a request carrying a secret never leaves.
        this.totals.blocked++
        const labels = [...new Set(hits.map((h) => `${h.kind}:${h.label}`))].join(', ')
        this.log({ at: new Date().toISOString(), run, upstream: '-', model: '-', status: 403, prompt_tokens: 0, completion_tokens: 0, ms: 0, error: `blocked: request contains ${labels}` })
        return json(res, 403, { error: { message: `aegis-router: request blocked, it contains ${labels}`, type: 'secret_in_request' } })
      }
    }
    const body = JSON.parse(raw) as Record<string, unknown>
    const tried = new Set<string>()
    let fallbackFrom: string | undefined

    for (;;) {
      const est = estimateTokens(body.messages ?? body, Math.min(Number(body.max_tokens ?? body.max_completion_tokens ?? 0) || 0, 4000))
      const u = await this.choose(run, est, tried)
      if (!u) {
        this.totals.refused++
        this.log({ at: new Date().toISOString(), run, upstream: '-', model: '-', status: 429, prompt_tokens: 0, completion_tokens: 0, ms: 0, error: 'all budgets exhausted' })
        return json(res, 429, { error: { message: 'aegis-router: every upstream is out of budget', type: 'rate_limit_exceeded' } })
      }
      tried.add(u.id)
      this.sticky.set(run, u.id)
      this.ledger.record(u.pools, est)
      this.persist()
      const t0 = Date.now()
      const outBody: Record<string, unknown> = { ...body, model: u.model }
      if (outBody.stream) outBody.stream_options = { include_usage: true }
      if (u.maxTokens && Number(outBody.max_tokens ?? 0) > u.maxTokens) outBody.max_tokens = u.maxTokens
      let up: Response
      try {
        up = await this.f(`${u.baseURL.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.env[u.keyEnv]}` },
          body: JSON.stringify(outBody),
        })
      } catch (err) {
        this.ledger.cooldown(u.pools, 30_000)
        this.log({ at: new Date().toISOString(), run, upstream: u.id, model: u.model, status: 0, prompt_tokens: 0, completion_tokens: 0, ms: Date.now() - t0, error: (err as Error).message })
        fallbackFrom = u.id
        this.totals.fallbacks++
        continue
      }
      if (up.status === 429 || up.status >= 500) {
        const retryAfter = Number(up.headers.get('retry-after')) || 0
        this.ledger.cooldown(u.pools, Math.max(retryAfter * 1000, up.status === 429 ? 20_000 : 10_000))
        const text = await up.text()
        this.log({ at: new Date().toISOString(), run, upstream: u.id, model: u.model, status: up.status, prompt_tokens: 0, completion_tokens: 0, ms: Date.now() - t0, error: text.slice(0, 200) })
        fallbackFrom = u.id
        this.totals.fallbacks++
        continue
      }
      // Success or a client error: pass it through, counting real usage when reported.
      const usage = { prompt_tokens: 0, completion_tokens: 0 }
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' })
      if (outBody.stream && up.body) {
        const dec = new TextDecoder()
        let buf = ''
        for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
          res.write(chunk)
          buf += dec.decode(chunk, { stream: true })
          let i: number
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim()
            buf = buf.slice(i + 1)
            if (!line.startsWith('data:') || line.includes('[DONE]')) continue
            try {
              const u2 = (JSON.parse(line.slice(5)) as { usage?: typeof usage }).usage
              if (u2) Object.assign(usage, { prompt_tokens: u2.prompt_tokens ?? 0, completion_tokens: u2.completion_tokens ?? 0 })
            } catch { /* partial or non-JSON line */ }
          }
        }
        res.end()
      } else {
        const text = await up.text()
        try {
          const u2 = (JSON.parse(text) as { usage?: typeof usage }).usage
          if (u2) Object.assign(usage, { prompt_tokens: u2.prompt_tokens ?? 0, completion_tokens: u2.completion_tokens ?? 0 })
        } catch { /* not JSON */ }
        res.end(text)
      }
      const actual = usage.prompt_tokens + usage.completion_tokens
      if (actual > 0) this.ledger.settle(u.pools, est, actual)
      this.persist()
      this.totals.requests++
      this.totals.prompt_tokens += usage.prompt_tokens
      this.totals.completion_tokens += usage.completion_tokens
      this.log({ at: new Date().toISOString(), run, upstream: u.id, model: u.model, status: up.status, ...usage, ms: Date.now() - t0, fallback_from: fallbackFrom })
      return
    }
  }

  listen(): Promise<{ port: number }> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) json(res, 500, { error: { message: `aegis-router: ${(err as Error).message}` } })
        else res.end()
      })
    })
    return new Promise((resolve) => {
      this.server!.listen(this.cfg.port ?? 18090, this.cfg.host ?? '127.0.0.1', () => {
        const a = this.server!.address()
        resolve({ port: typeof a === 'object' && a ? a.port : 0 })
      })
    })
  }

  close(): Promise<void> {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()))
  }
}

function json(res: ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = ''
    req.on('data', (d) => (s += d))
    req.on('end', () => resolve(s))
    req.on('error', reject)
  })
}

/** Load config/router.json; `env` lets callers inject keys (tests) or restrict them. */
export function loadRouterConfig(path: string, overrides: Partial<RouterConfig> = {}): RouterConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as RouterConfig & { _comment?: unknown }
  delete (raw as { _comment?: unknown })._comment
  return { ...raw, ...overrides }
}
