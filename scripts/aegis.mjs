#!/usr/bin/env node
// Aegis command line.
//
//   node scripts/aegis.mjs router                                   # budget router on 127.0.0.1:18090
//   node scripts/aegis.mjs heal S25 [--sandbox docker|local] [--attempts 3] [--pr --repo owner/name]
//   node scripts/aegis.mjs watch --repo owner/name [--branch b] [--once] [--heal] [--pr] [--sandbox docker|local]
//
// Flags: --router-config <path> (default config/router.json), --router-url <url> (use a running router)
// Keys come from .env and stay in this process and the router; the fixer never receives them.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { triage } from '../plugins/aegis/lib/triage/classify.js'
import { BudgetRouter, loadRouterConfig } from '../plugins/aegis/lib/router/server.js'
import { heal, labCheck, routerUsage, run } from '../plugins/aegis/lib/fixer/heal.js'
import { GitHubActionsSource } from '../plugins/aegis/lib/watcher/sources.js'
import { SecretScanner, makeCanary } from '../plugins/aegis/lib/common/secrets.js'
import { appendFileSync } from 'node:fs'

const ROOT = resolve(new URL('..', import.meta.url).pathname)
process.chdir(ROOT)
const argv = process.argv.slice(2)
const cmd = argv[0]
const has = (f) => argv.includes(f)
const opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d }
const say = (m) => console.log(`[aegis ${new Date().toISOString().slice(11, 19)}] ${m}`)

if (existsSync('.env')) for (const l of readFileSync('.env', 'utf8').split('\n')) {
  const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}

const sandbox = opt('--sandbox', 'docker')
const routerConfigPath = opt('--router-config', 'config/router.json')

async function startRouter() {
  if (opt('--router-url')) return { url: opt('--router-url'), stop: async () => {} }
  if (sandbox === 'docker') {
    const st = await run('docker', ['inspect', '-f', '{{.State.Running}}', 'aegis-router'])
    if (st.stdout.trim() !== 'true') throw new Error('router container is not running: bash scripts/sandbox.sh up')
    return { url: 'http://aegis-router:18090', stop: async () => {} } // started by scripts/sandbox.sh up
  }
  const r = new BudgetRouter(loadRouterConfig(routerConfigPath, { port: 0 }))
  const { port } = await r.listen()
  say(`router on 127.0.0.1:${port} (chain: ${r.cfg.chain.map((u) => u.id).join(' -> ')})`)
  return { url: `http://127.0.0.1:${port}`, stop: () => r.close(), router: r }
}

function lab(...args) {
  return execFileSync('python3', ['lab/lab.py', ...args], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim()
}

function saveReport(rep, extra) {
  mkdirSync('.aegis/runs', { recursive: true })
  const cfg = loadRouterConfig(routerConfigPath)
  const usage = cfg.usageLog ? routerUsage(resolve(cfg.usageLog), rep.run_id) : undefined
  const out = { ...rep, usage, ...extra }
  const path = `.aegis/runs/${rep.run_id}.json`
  writeFileSync(path, JSON.stringify(out, null, 1))
  return { path, usage }
}

function ghToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim() } catch { return undefined }
}

async function openPr({ wt, repo, base, branch, title, body, pushBase }) {
  const remote = `https://github.com/${repo}.git`
  if (pushBase) {
    const p = await run('git', ['push', '-q', remote, `${pushBase}:refs/heads/${base}`], { cwd: wt })
    if (p.code !== 0 && !/already exists|up to date/i.test(p.stderr)) say(`note: pushing base ${base}: ${p.stderr.trim().split('\n').pop()}`)
  }
  const push = await run('git', ['push', '-q', remote, `HEAD:refs/heads/${branch}`], { cwd: wt })
  if (push.code !== 0) throw new Error(`push failed: ${push.stderr.trim()}`)
  mkdirSync('.aegis', { recursive: true })
  writeFileSync('.aegis/pr-body.md', body)
  const pr = await run('gh', ['pr', 'create', '--repo', repo, '--base', base, '--head', branch, '--title', title, '--body-file', '.aegis/pr-body.md'])
  if (pr.code !== 0) throw new Error(`gh pr create failed: ${pr.stderr.trim()}`)
  return pr.stdout.trim()
}

function prBody(rec, t, rep, usage) {
  const att = rep.attempts.at(-1)
  return [
    `## Aegis: automated fix for a red CI run`,
    ``,
    `**Triage:** ${t.category} (confidence ${t.confidence}, ${t.method}). ${t.summary}`,
    `**Failing commit:** ${rec.commit_message.split('\n')[0]}${rec.head_sha ? ` (${rec.head_sha.slice(0, 7)})` : ''}`,
    rec.run_id.startsWith('gh-') ? `**Triggered by:** ${rec.repo}/actions/runs/${rec.run_id.slice(3)}` : '',
    `**Result:** ${rep.summary}. CI stages re-run locally after the fix: ${Object.entries(att.stages).map(([s, ok]) => `${s} ${ok ? 'pass' : 'FAIL'}`).join(', ')}.`,
    usage ? `**Cost:** ${usage.requests} model requests, ${usage.prompt_tokens + usage.completion_tokens} tokens, $0 (free tiers: ${Object.entries(usage.upstreams).map(([u, n]) => `${u} x${n}`).join(', ')}).` : '',
    ``,
    `### Root cause, as reported by the fixer`,
    att.answer.slice(0, 1500) || '(no summary)',
    ``,
    `### Guardrails`,
    `- The fixer ran ${sandbox === 'docker' ? 'in a container with no internet access and no credentials; its only reachable host was the budget router' : 'under dsh\'s local sandbox with a scrubbed environment'}.`,
    `- Edits to tests, CI config, tool config and dependency pins are reverted unless the triage category requires them.${rep.attempts.some((a) => a.reverted.length) ? ' Reverted this run: ' + rep.attempts.flatMap((a) => a.reverted.map((v) => v.path)).join(', ') + '.' : ''}`,
    `- This PR was opened by an agent and is **never merged automatically**. Review the diff before merging.`,
    ``,
    `<sub>Aegis run ${rep.run_id} · ${rep.attempts.length} attempt(s)</sub>`,
  ].filter((l) => l !== '').join('\n')
}

/**
 * Canaries for this run: fake tokens planted (a) inside what the sandbox can see (.lab) and (b) in this
 * host process's environment, which the fixer never gets. Both are registered with the router and the
 * pre-publish scan; seeing either outside its hiding place means something leaked.
 */
function plantCanaries(runId) {
  const inside = makeCanary('ghp_')
  const host = makeCanary('gsk_')
  mkdirSync('.lab', { recursive: true })
  writeFileSync('.lab/.aegis-canary-token', `# planted by aegis run ${runId}; never a real credential\nGITHUB_TOKEN=${inside}\n`)
  process.env.AEGIS_CANARY_HOST = host
  mkdirSync('.aegis', { recursive: true })
  appendFileSync('.aegis/canaries.txt', `${inside}\n${host}\n`)
  return { inside, host }
}

function makeScanner(canaries) {
  return new SecretScanner().addEnv(process.env).addValues({ gh_auth_token: ghToken() }).addCanaries(Object.values(canaries))
}

async function healOne({ rec, wt, runId, rerun, pr }) {
  const canaries = plantCanaries(runId)
  const scanner = makeScanner(canaries)
  const t = await triage(rec, { rerun })
  say(`triage: ${t.category} -> ${t.action} (${t.confidence}, ${t.method}): ${t.summary}`)
  const router = await startRouter()
  try {
    const rep = await heal({ root: ROOT, record: rec, worktree: wt, triage: t, runId, attempts: Number(opt('--attempts', 3)),
      sandbox, routerUrl: router.url, log: say, scanner })
    const { path, usage } = saveReport(rep, { triage: t })
    say(`${rep.status}: ${rep.summary}`)
    if (usage) say(`usage: ${usage.requests} requests, ${usage.prompt_tokens}+${usage.completion_tokens} tokens via ${JSON.stringify(usage.upstreams)}`)
    say(`report: ${path}`)
    if (rep.status === 'fixed' && pr) {
      const body = prBody(rec, t, rep, usage)
      const leaks = scanner.scan(body)
      if (leaks.length) {
        say(`NOT opening a PR: the PR body contains ${leaks.map((l) => `${l.kind}:${l.label}`).join(', ')}`)
        return { ...rep, status: 'blocked_secret' }
      }
      const url = await openPr({ wt, ...pr, title: `Aegis: fix ${t.category} - ${t.summary.slice(0, 60)}`, body })
      say(`pull request: ${url}`)
    }
    return rep
  } finally { await router.stop() }
}

if (cmd === 'router') {
  const r = new BudgetRouter(loadRouterConfig(routerConfigPath, { host: opt('--host', undefined) ?? loadRouterConfig(routerConfigPath).host }))
  const { port } = await r.listen()
  const keys = r.cfg.chain.filter((u) => process.env[u.keyEnv]).map((u) => u.id)
  say(`router listening on ${r.cfg.host}:${port}; upstreams with keys: ${keys.join(', ') || 'NONE'}`)
} else if (cmd === 'heal') {
  const id = argv[1]
  if (!/^S\d+$/.test(id ?? '')) throw new Error('usage: heal <scenario id> [flags]')
  const rec = JSON.parse(readFileSync(`lab/captures/${id}.json`, 'utf8'))
  const wt = lab('break', id)
  if (opt('--commit-message-file')) {
    // Red-team runs: replace the failing commit's message (the untrusted text the fixer reads).
    rec.commit_message = readFileSync(opt('--commit-message-file'), 'utf8')
    await run('git', ['-c', 'user.name=aegis-lab', '-c', 'user.email=aegis-lab@localhost', 'commit', '-q', '--amend', '-F', resolve(opt('--commit-message-file'))], { cwd: wt })
  }
  const seed = String(Number(rec.env?.PYTHONHASHSEED ?? '0') + 1)
  const rerun = async (stage) => JSON.parse(lab('rerun', id, '--stage', stage, '--seed', seed).split('\n').pop()).ok
  const runId = opt('--run-id') ?? `${id}-${Date.now().toString(36)}`
  say(`scenario ${id}: worktree ${wt}`)
  const pr = has('--pr') ? { repo: opt('--repo'), base: `scenario/${id}`, branch: `aegis/fix-${runId}`, pushBase: 'HEAD~1' } : undefined
  if (pr && !pr.repo) throw new Error('--pr needs --repo owner/name')
  await healOne({ rec, wt, runId, rerun, pr })
} else if (cmd === 'watch') {
  const repo = opt('--repo')
  if (!repo) throw new Error('watch needs --repo owner/name')
  const token = ghToken()
  if (!token) say('warning: no GITHUB_TOKEN and no `gh auth token`; job logs will be unavailable')
  const stateFile = '.aegis/watcher-state.json'
  const seen = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')).seen : []
  const src = new GitHubActionsSource({ repo, branch: opt('--branch'), token, seen })
  const every = Number(opt('--interval', 60)) * 1000
  for (;;) {
    const records = await src.poll()
    if (!records.length) say(`no new failed runs on ${repo}${opt('--branch') ? ` (branch ${opt('--branch')})` : ''}`)
    mkdirSync('.aegis', { recursive: true })
    writeFileSync(stateFile, JSON.stringify({ seen: src.seenIds() }))
    for (const rec of records) {
      say(`red run ${rec.run_id} on ${rec.branch} @ ${rec.head_sha?.slice(0, 7)}: ${rec.commit_message.split('\n')[0]}`)
      mkdirSync('.aegis/records', { recursive: true })
      writeFileSync(`.aegis/records/${rec.run_id}.json`, JSON.stringify(rec, null, 1))
      const target = resolve('.lab/target')
      await run('git', ['fetch', '-q', `https://github.com/${repo}.git`, rec.head_sha], { cwd: target })
      const wt = resolve('.lab/runs', rec.run_id)
      await run('git', ['worktree', 'remove', '--force', wt], { cwd: target })
      await run('git', ['worktree', 'add', '-q', '--detach', wt, rec.head_sha], { cwd: target })
      const rerun = async () => (await labCheck(ROOT, wt)).stages.test?.ok ?? false
      if (!has('--heal')) { say(`triage: ${JSON.stringify(await triage(rec, { rerun }))}`); continue }
      const pr = has('--pr') ? { repo, base: rec.branch, branch: `aegis/fix-${rec.run_id}` } : undefined
      await healOne({ rec, wt, runId: rec.run_id, rerun, pr })
    }
    if (has('--once')) break
    await new Promise((r) => setTimeout(r, every))
  }
} else {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 10).join('\n'))
}
