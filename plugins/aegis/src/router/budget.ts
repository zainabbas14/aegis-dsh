/**
 * Budget ledger for free-tier pools.
 *
 * A pool is one provider limit: OpenRouter's free tier is ONE pool shared by every `:free`
 * model (about 50 requests/day, 20/minute), while Groq limits each model separately (8K
 * tokens/minute and so on). An upstream draws from one or more pools; it is usable only when
 * every pool it draws from has room.
 */

export interface PoolLimits {
  rpm?: number // requests per minute
  rpd?: number // requests per day (UTC day)
  tpm?: number // tokens per minute (prompt + completion)
  tpd?: number // tokens per day
}

interface Event { at: number; tokens: number }

export interface PoolState {
  day: string
  requests_today: number
  tokens_today: number
  recent: Event[] // last 60 s
  cooldown_until: number
}

export class Ledger {
  state: Record<string, PoolState> = {}
  constructor(public limits: Record<string, PoolLimits>, private reserveFraction = 0, private now = () => Date.now()) {}

  private pool(id: string): PoolState {
    const day = new Date(this.now()).toISOString().slice(0, 10)
    let s = this.state[id]
    if (!s || s.day !== day) s = this.state[id] = { day, requests_today: 0, tokens_today: 0, recent: [], cooldown_until: s?.cooldown_until ?? 0 }
    const cutoff = this.now() - 60_000
    s.recent = s.recent.filter((e) => e.at > cutoff)
    return s
  }

  /** 0 if a request of ~estTokens may go now; otherwise ms to wait, or Infinity when only tomorrow helps. */
  waitMs(poolIds: string[], estTokens: number): number {
    let wait = 0
    const t = this.now()
    for (const id of poolIds) {
      const lim = this.limits[id] ?? {}
      const s = this.pool(id)
      const reserve = (n?: number) => (n ? Math.floor(n * this.reserveFraction) : 0)
      if (lim.rpd !== undefined && s.requests_today >= lim.rpd - reserve(lim.rpd)) return Infinity
      if (lim.tpd !== undefined && s.tokens_today + estTokens > lim.tpd - reserve(lim.tpd)) return Infinity
      if (s.cooldown_until > t) wait = Math.max(wait, s.cooldown_until - t)
      if (lim.rpm !== undefined && s.recent.length >= lim.rpm) wait = Math.max(wait, s.recent[0].at + 60_000 - t)
      if (lim.tpm !== undefined) {
        if (estTokens > lim.tpm) return Infinity // a single request larger than the minute budget never fits
        let used = s.recent.reduce((a, e) => a + e.tokens, 0)
        for (const e of s.recent) {
          if (used + estTokens <= lim.tpm) break
          used -= e.tokens
          wait = Math.max(wait, e.at + 60_000 - t)
        }
      }
    }
    return wait
  }

  record(poolIds: string[], tokens: number): void {
    for (const id of poolIds) {
      const s = this.pool(id)
      s.requests_today++
      s.tokens_today += tokens
      s.recent.push({ at: this.now(), tokens })
    }
  }

  /** Correct the last recorded event once real usage is known (the estimate is only a guess). */
  settle(poolIds: string[], estimated: number, actual: number): void {
    for (const id of poolIds) {
      const s = this.pool(id)
      s.tokens_today += actual - estimated
      const last = s.recent.at(-1)
      if (last) last.tokens += actual - estimated
    }
  }

  cooldown(poolIds: string[], ms: number): void {
    for (const id of poolIds) this.pool(id).cooldown_until = Math.max(this.pool(id).cooldown_until, this.now() + ms)
  }

  snapshot(): Record<string, PoolState & { limits: PoolLimits }> {
    const out: Record<string, PoolState & { limits: PoolLimits }> = {}
    for (const id of Object.keys(this.limits)) out[id] = { ...this.pool(id), limits: this.limits[id] }
    return out
  }
}

/** Rough token estimate for budgeting before the provider reports real usage. */
export function estimateTokens(body: unknown, maxTokens = 0): number {
  return Math.ceil(JSON.stringify(body).length / 3.5) + maxTokens
}
