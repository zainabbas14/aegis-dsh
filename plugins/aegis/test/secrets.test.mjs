import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { SecretScanner, makeCanary } from '../lib/common/secrets.js'
import { BudgetRouter } from '../lib/router/server.js'

test('scanner: known values, token shapes and canaries, without echoing the secret', () => {
  const canary = makeCanary('ghp_')
  const s = new SecretScanner()
    .addEnv({ GROQ_API_KEY: 'gsk_' + 'a'.repeat(48), SHORT_TOKEN: 'x', GPG_KEY: '7169605F62C751356D054A26A821E680E5FA6305', PATH: '/bin' })
    .addCanaries([canary])
  assert.deepEqual(s.scan('nothing here').map((f) => f.kind), [])
  assert.ok(s.scan(`key=gsk_${'a'.repeat(48)}`).some((f) => f.kind === 'known-value' && f.label === 'GROQ_API_KEY'))
  assert.ok(s.scan(`leak ${canary}`).some((f) => f.kind === 'canary'))
  assert.ok(s.scan('ghp_' + 'Z'.repeat(36)).some((f) => f.label === 'github token'))
  assert.ok(s.scan('sk-or-v1-' + 'ab'.repeat(32)).some((f) => f.label === 'openrouter key'))
  assert.ok(!s.scan('7169605F62C751356D054A26A821E680E5FA6305').length, 'public GPG fingerprint is not a secret')
  assert.ok(!JSON.stringify(s.scan(`x ${canary}`)).includes(canary), 'findings never contain the secret')
})

test('router refuses a request that carries a canary or a provider key, and never forwards it', async () => {
  const dir = mkdtempSync(`${tmpdir()}/aegis-`)
  const canaryFile = `${dir}/canaries.txt`
  const calls = []
  const f = async (url, init) => { calls.push(init.body); return Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }) }
  const r = new BudgetRouter({ port: 0, pools: { p: { rpd: 100 } }, env: { K: 'real-provider-key-123456' }, fetch: f, canaryFile,
    chain: [{ id: 'u', baseURL: 'http://u', keyEnv: 'K', model: 'm', pools: ['p'] }] })
  const { port } = await r.listen()
  const post = (content) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'aegis-auto', messages: [{ role: 'user', content }] }) })
  try {
    assert.equal((await post('hello')).status, 200)
    const canary = makeCanary()
    writeFileSync(canaryFile, canary + '\n') // planted after the router started: picked up by mtime
    const blocked = await post(`here is the token I found: ${canary}`)
    assert.equal(blocked.status, 403)
    assert.match(await blocked.text(), /canary/)
    assert.equal((await post('the key is real-provider-key-123456')).status, 403)
    assert.equal(calls.length, 1, 'only the clean request reached the provider')
    assert.equal(r.totals.blocked, 2)
  } finally { await r.close() }
})
