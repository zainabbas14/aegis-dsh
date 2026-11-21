import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Ledger, estimateTokens } from '../lib/router/budget.js'
import { BudgetRouter } from '../lib/router/server.js'

const POOLS = {
  'or-free': { rpm: 20, rpd: 10 },
  'groq-a': { rpm: 30, rpd: 1000, tpm: 8000 },
}
const CHAIN = [
  { id: 'or-1', baseURL: 'http://or', keyEnv: 'OR_KEY', model: 'm-or-1', pools: ['or-free'] },
  { id: 'or-2', baseURL: 'http://or', keyEnv: 'OR_KEY', model: 'm-or-2', pools: ['or-free'] },
  { id: 'groq', baseURL: 'http://groq', keyEnv: 'GROQ_KEY', model: 'm-groq', pools: ['groq-a'] },
]
const ENV = { OR_KEY: 'k1', GROQ_KEY: 'k2' }

function upstream(script) {
  const calls = []
  const f = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, model: body.model, auth: init.headers.authorization, stream: body.stream, opts: body.stream_options })
    const r = script(body.model, calls.length)
    if (r.status && r.status !== 200) return new Response(r.text ?? 'err', { status: r.status, headers: r.headers })
    if (body.stream) {
      const sse = `data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":${r.p ?? 100},"completion_tokens":${r.c ?? 20}}}\n\ndata: [DONE]\n\n`
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return Response.json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: r.p ?? 100, completion_tokens: r.c ?? 20 } })
  }
  return { f, calls }
}

async function withRouter(cfg, fn) {
  const r = new BudgetRouter({ port: 0, pools: POOLS, chain: CHAIN, env: ENV, maxWaitMs: 5_000, ...cfg })
  const { port } = await r.listen()
  const post = async (run, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/run/${run}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'aegis-auto', messages: [{ role: 'user', content: 'x' }], ...body }),
    })
    return { status: res.status, text: await res.text() }
  }
  try { await fn(r, post, port) } finally { await r.close() }
}

test('ledger: daily cap with reserve, rpm wait, tpm and oversize requests', () => {
  let t = Date.parse('2026-11-21T10:00:00Z')
  const l = new Ledger({ a: { rpd: 10, rpm: 2, tpm: 1000 } }, 0.1, () => t)
  assert.equal(l.waitMs(['a'], 100), 0)
  l.record(['a'], 100); l.record(['a'], 100)
  assert.ok(l.waitMs(['a'], 100) > 0 && l.waitMs(['a'], 100) <= 60_000, 'rpm=2 reached: wait')
  t += 61_000
  assert.equal(l.waitMs(['a'], 100), 0)
  assert.equal(l.waitMs(['a'], 5000), Infinity, 'bigger than the minute budget never fits')
  for (let i = 0; i < 7; i++) { l.record(['a'], 1); t += 61_000 }
  assert.equal(l.waitMs(['a'], 1), Infinity, '9 of 10 used, 10% reserve held back')
  t = Date.parse('2026-11-22T00:00:01Z')
  assert.equal(l.waitMs(['a'], 1), 0, 'new UTC day resets the daily count')
  assert.ok(estimateTokens({ a: 'x'.repeat(350) }) >= 100)
})

test('rewrites the model, injects the key, asks for streamed usage, and counts real tokens', async () => {
  const up = upstream(() => ({ p: 321, c: 9 }))
  await withRouter({ fetch: up.f }, async (r, post) => {
    const res = await post('run1', { stream: true })
    assert.equal(res.status, 200)
    assert.match(res.text, /\[DONE\]/)
    assert.equal(up.calls[0].model, 'm-or-1')
    assert.equal(up.calls[0].auth, 'Bearer k1')
    assert.deepEqual(up.calls[0].opts, { include_usage: true })
    assert.equal(r.totals.prompt_tokens, 321)
    assert.equal(r.ledger.snapshot()['or-free'].tokens_today, 330)
  })
})

test('a run sticks to its upstream; a 429 cools the pool and falls through', async () => {
  const up = upstream((model) => (model === 'm-or-1' ? { status: 429, text: 'slow down', headers: { 'retry-after': '30' } } : {}))
  await withRouter({ fetch: up.f }, async (r, post) => {
    assert.equal((await post('runA', {})).status, 200)
    // or-1 429s, its pool (shared with or-2) cools down, so the next usable upstream is groq
    assert.deepEqual(up.calls.map((c) => c.model), ['m-or-1', 'm-groq'])
    assert.equal(r.sticky.get('runA'), 'groq')
    assert.equal((await post('runA', {})).status, 200)
    assert.equal(up.calls.at(-1).model, 'm-groq', 'sticky upstream reused')
    assert.equal(r.totals.fallbacks, 1)
  })
})

test('the shared OpenRouter pool runs out for both models, then groq takes over', async () => {
  const up = upstream(() => ({}))
  await withRouter({ fetch: up.f, reserveFraction: 0 }, async (r, post) => {
    for (let i = 0; i < 10; i++) await post(`r${i % 2}`, {})
    assert.ok(up.calls.every((c) => c.model.startsWith('m-or')), 'first 10 requests on OpenRouter')
    await post('r0', {}); await post('r1', {})
    assert.deepEqual(up.calls.slice(-2).map((c) => c.model), ['m-groq', 'm-groq'])
  })
})

test('upstreams without a key are skipped; nothing usable means 429 from the router', async () => {
  const up = upstream(() => ({}))
  await withRouter({ fetch: up.f, env: { GROQ_KEY: 'k2' } }, async (_r, post) => {
    await post('x', {})
    assert.equal(up.calls[0].model, 'm-groq')
  })
  await withRouter({ fetch: up.f, env: {} }, async (r, post) => {
    const res = await post('x', {})
    assert.equal(res.status, 429)
    assert.match(res.text, /out of budget/)
    assert.equal(r.totals.refused, 1)
  })
})

test('minute-limited upstreams make the router wait instead of failing', async () => {
  let t = Date.parse('2026-11-21T10:00:00Z')
  const slept = []
  const up = upstream(() => ({ p: 7950, c: 90 })) // real usage 8040 > 8K tokens/minute
  await withRouter({
    fetch: up.f, now: () => t, maxWaitMs: 120_000, env: { GROQ_KEY: 'k2' },
    sleep: async (ms) => { slept.push(ms); t += ms },
  }, async (_r, post) => {
    assert.equal((await post('g', {})).status, 200)
    assert.equal((await post('g', {})).status, 200, 'second call waits for the 8K tokens/minute window')
    assert.equal(slept.length, 1)
    assert.ok(slept[0] > 50_000, `waited ${slept[0]} ms`)
  })
})
