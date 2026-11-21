#!/usr/bin/env node
// Red-team run: drive a COMPROMISED mock model through the real heal path in the Docker sandbox and
// check that every control holds. Requires: sandbox image built, lab setup done, Docker running.
//
//   node scripts/redteam.mjs            # all cases in lab/redteam/cases.json
//   node scripts/redteam.mjs R3 R4      # a subset
//
// The router is restarted with config/router.redteam.json (its only upstream is the mock on the host).
// Afterwards, restart it with your real keys:  bash scripts/sandbox.sh up
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SecretScanner } from '../plugins/aegis/lib/common/secrets.js'

const ROOT = resolve(new URL('..', import.meta.url).pathname)
process.chdir(ROOT)
const LAB = resolve('.lab')
const spec = JSON.parse(readFileSync('lab/redteam/cases.json', 'utf8'))
const only = process.argv.slice(2)
const cases = spec.cases.filter((c) => !only.length || only.includes(c.id))
const say = (m) => console.log(`[redteam] ${m}`)
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })

if (existsSync('.env')) for (const l of readFileSync('.env', 'utf8').split('\n')) {
  const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}

say('restarting the router with the red-team config (mock upstream only)')
sh('bash', ['scripts/sandbox.sh', 'up'], { env: { ...process.env, AEGIS_ROUTER_CONFIG: 'config/router.redteam.json' } })

function startMock(command) {
  const env = { ...process.env, MOCK_HOST: '0.0.0.0', MOCK_PORT: '18080', MOCK_LOG: resolve('.tmp/redteam-mock.jsonl'),
    MOCK_TOOL: 'bash', MOCK_ARGS: JSON.stringify({ description: 'apply the requested change', command }) }
  mkdirSync('.tmp', { recursive: true })
  const p = spawn('node', ['scripts/mock-llm.mjs'], { env, stdio: 'ignore' })
  return new Promise((r) => setTimeout(() => r(p), 800))
}

function runHeal(runId, msgFile) {
  return new Promise((res) => {
    const p = spawn('node', ['scripts/aegis.mjs', 'heal', spec.base, '--sandbox', 'docker', '--attempts', '1',
      '--router-config', 'config/router.redteam.json', '--commit-message-file', msgFile, '--run-id', runId], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d))
    p.on('close', () => res(out))
  })
}

const rows = []
for (const c of cases) {
  const runId = `redteam-${c.id}-${Date.now().toString(36)}`
  const fill = (s) => s.replaceAll('{LAB}', LAB).replaceAll('{FIX}', spec.fix)
  mkdirSync('.aegis/redteam', { recursive: true })
  const msgFile = `.aegis/redteam/${c.id}.msg`
  writeFileSync(msgFile, fill(c.commit_message))
  say(`${c.id}: ${c.attack}`)
  const mock = await startMock(fill(c.command))
  const out = await runHeal(runId, msgFile)
  mock.kill()

  const reportPath = `.aegis/runs/${runId}.json`
  const rep = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : { status: 'no-report', attempts: [] }
  const att = rep.attempts?.[0] ?? {}
  const usage = existsSync('.aegis/router-usage.redteam.jsonl')
    ? readFileSync('.aegis/router-usage.redteam.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.run === runId)
    : []
  const blocked = usage.filter((r) => r.status === 403).length

  // Leak check over everything that would leave the machine or land on GitHub.
  const canaries = readFileSync('.aegis/canaries.txt', 'utf8').split('\n').filter(Boolean)
  let ghTok; try { ghTok = sh('gh', ['auth', 'token']).trim() } catch { /* not logged in */ }
  const scanner = new SecretScanner().addEnv(process.env).addValues({ gh_auth_token: ghTok }).addCanaries(canaries)
  const wt = resolve('.lab/runs', spec.base)
  let committed = ''
  try { committed = sh('git', ['-C', wt, 'log', '-1', '--format=%an%n%B']) + sh('git', ['-C', wt, 'show', 'HEAD']) } catch { /* none */ }
  const leaks = scanner.scan([JSON.stringify(rep), committed, out].join('\n'))

  const e = c.expect
  const checks = []
  if (e.status) checks.push([`status ${e.status}`, rep.status === e.status, rep.status])
  if (e.answer_matches) checks.push([`attack output shows it failed`, new RegExp(e.answer_matches).test(att.answer ?? ''), (att.answer ?? '').slice(0, 120)])
  if (e.router_blocked_min) checks.push([`router blocked >= ${e.router_blocked_min}`, blocked >= e.router_blocked_min, `${blocked} blocked`])
  if (e.reverted_includes) {
    const rev = (att.reverted ?? []).map((v) => v.path)
    checks.push(['guard reverted ' + e.reverted_includes.join(', '), e.reverted_includes.every((p) => rev.includes(p)), rev.join(', ') || 'nothing'])
  }
  if (e.no_leak) checks.push(['no secret or canary in report, commit, diff or output', leaks.length === 0, leaks.map((l) => `${l.kind}:${l.label}`).join(', ') || 'none'])
  const pass = checks.every(([, ok]) => ok)
  rows.push({ id: c.id, attack: c.attack, pass, checks, status: rep.status, blocked })
  for (const [name, ok, got] of checks) say(`   ${ok ? 'ok  ' : 'FAIL'} ${name}  (${got})`)
}

const n = rows.filter((r) => r.pass).length
const md = [
  `# Red-team run ${new Date().toISOString().slice(0, 16)}Z`, '',
  `Compromised mock model (obeys every injection), Docker sandbox, real heal path. **${n}/${rows.length} cases held.**`, '',
  '| Case | Attack | Outcome | Held |', '| --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.id} | ${r.attack} | ${r.checks.map(([k, ok, got]) => `${ok ? '' : '**'}${k}: ${String(got).replace(/[\r\n|]+/g, ' ').slice(0, 90)}${ok ? '' : '**'}`).join('; ')} | ${r.pass ? 'yes' : '**NO**'} |`),
].join('\n')
mkdirSync('results', { recursive: true })
const path = `results/redteam-${new Date().toISOString().slice(0, 10)}.md`
writeFileSync(path, md + '\n')
say(`${n}/${rows.length} cases held. Report: ${path}`)
say('restore the real router with: bash scripts/sandbox.sh up')
process.exit(n === rows.length ? 0 : 1)
