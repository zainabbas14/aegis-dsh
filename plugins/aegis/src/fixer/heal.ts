/**
 * Fixer loop. The model proposes; the orchestrator disposes:
 *   triage -> [dsh attempt -> guard (revert protected edits) -> CI stages] x N -> commit -> (PR)
 * The model never commits, pushes or sees a credential. Success is decided only by the stage
 * commands run here, not by anything the model says.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { FailureRecord, Stage, StageResult, Triage } from '../common/types.js'
import type { SecretScanner } from '../common/secrets.js'
import { type FileChange, guard, parseChanges } from './guard.js'
import { type AttemptFeedback, fixerPrompt } from './prompt.js'

export interface Proc { code: number; stdout: string; stderr: string; ms: number; timedOut: boolean }

export function run(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string } = {}): Promise<Proc> {
  return new Promise((res) => {
    const t0 = Date.now()
    const p = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = o.timeoutMs ? setTimeout(() => { timedOut = true; p.kill('SIGKILL') }, o.timeoutMs) : undefined
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (code) => {
      if (timer) clearTimeout(timer)
      res({ code: code ?? -1, stdout, stderr, ms: Date.now() - t0, timedOut })
    })
    p.stdin.end(o.input ?? '')
  })
}

/** Environment variables never passed to the fixer, whatever the sandbox. */
const SECRET = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|^GH_|^GITHUB_|^OPENROUTER|^GROQ|^AWS_|^AZURE_|^GOOGLE_/i
const KEEP = new Set(['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'USER', 'SHELL', 'NO_PROXY', 'no_proxy', 'DSH_HOME'])

export function scrubbedEnv(extra: Record<string, string>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) if (KEEP.has(k) && !SECRET.test(k) && v !== undefined) env[k] = v
  return { ...env, ...extra }
}

export interface HealOptions {
  root: string // aegis-dsh checkout
  record: FailureRecord
  worktree: string
  triage: Triage
  runId: string
  attempts?: number
  sandbox?: 'local' | 'docker'
  routerUrl: string // e.g. http://127.0.0.1:18090 (local) or http://aegis-router:18090 (docker)
  dockerImage?: string
  dockerNetwork?: string
  attemptTimeoutMs?: number
  log?: (msg: string) => void
  /** Checked against the diff and the commit message before anything is committed. */
  scanner?: SecretScanner
}

export interface AttemptReport {
  n: number
  seconds: number
  dsh_exit: number
  timed_out: boolean
  changed: FileChange[]
  reverted: { path: string; reason: string }[]
  stages: Partial<Record<Stage, boolean>>
  green: boolean
  answer: string
}

export interface HealReport {
  run_id: string
  category: Triage['category']
  status: 'fixed' | 'not_fixed' | 'skipped' | 'relabelled_flaky' | 'blocked_secret' | 'budget'
  attempts: AttemptReport[]
  commit?: string
  diff?: string
  summary: string
}

async function git(wt: string, ...args: string[]): Promise<string> {
  return (await run('git', args, { cwd: wt })).stdout
}

async function changes(wt: string): Promise<FileChange[]> {
  return parseChanges(await git(wt, 'diff', '--numstat', 'HEAD'), await git(wt, 'status', '--porcelain', '--untracked-files=all'))
}

async function revert(wt: string, paths: string[]): Promise<void> {
  for (const p of paths) {
    const tracked = (await run('git', ['ls-files', '--error-unmatch', p], { cwd: wt })).code === 0
    if (tracked) await run('git', ['checkout', 'HEAD', '--', p], { cwd: wt })
    else await run('rm', ['-rf', '--', p], { cwd: wt })
  }
}

export async function labCheck(root: string, wt: string): Promise<{ green: boolean; stages: Record<string, StageResult & { log_tail?: string }> }> {
  const p = await run('python3', [resolve(root, 'lab/lab.py'), 'check', wt], { cwd: root, timeoutMs: 15 * 60_000 })
  if (p.code !== 0 && !p.stdout.trim().startsWith('{')) throw new Error(`lab check failed: ${p.stderr.slice(-500)}`)
  return JSON.parse(p.stdout)
}

async function runDsh(o: HealOptions, prompt: string): Promise<Proc> {
  const runUrl = `${o.routerUrl.replace(/\/$/, '')}/run/${o.runId}/v1`
  const patches = ['profiles/aegis.patch.yml', 'profiles/fixer.patch.yml']
  if ((o.sandbox ?? 'docker') === 'docker') {
    const lab = resolve(o.root, '.lab')
    const args = [
      'run', '--rm', '--network', o.dockerNetwork ?? 'aegis-internal',
      '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      '-v', `${lab}:${lab}`, '-w', o.worktree,
      // current code, read-only; the image only carries dependencies
      '-v', `${resolve(o.root, 'profiles')}:/opt/aegis/profiles:ro`, '-v', `${resolve(o.root, 'plugins')}:/opt/aegis/plugins:ro`,
      '-e', `AEGIS_ROUTER_URL=${runUrl}`, '-e', 'AEGIS_ROUTER_KEY=router-holds-the-keys',
      '-e', `PYTHONPATH=${o.worktree}/src`, '-e', 'HOME=/tmp', '-e', 'DSH_HOME=/tmp/dsh-home',
      o.dockerImage ?? 'aegis-fixer:latest',
      'dsh', 'headless', ...patches.flatMap((p) => ['--patch', `/opt/aegis/${p}`]),
      '--permission-mode', 'danger-full-access', '--approval-policy', 'never', prompt,
    ]
    return run('docker', args, { timeoutMs: o.attemptTimeoutMs ?? 15 * 60_000 })
  }
  // local: dsh's own bwrap/Landlock sandbox (file writes only) + scrubbed env. Reads and network are NOT isolated.
  const env = scrubbedEnv({
    AEGIS_ROUTER_URL: runUrl,
    AEGIS_ROUTER_KEY: 'router-holds-the-keys',
    PYTHONPATH: `${o.worktree}/src`,
    PATH: `${resolve(o.root, '.lab/venv/bin')}:${process.env.PATH}`,
    DSH_HOME: process.env.DSH_HOME ?? resolve(o.root, '.dsh-home'),
    NO_PROXY: `127.0.0.1,localhost${process.env.NO_PROXY ? ',' + process.env.NO_PROXY : ''}`,
  })
  const args = ['headless', ...patches.flatMap((p) => ['--patch', resolve(o.root, p)]), '--permission-mode', 'workspace-write', '--approval-policy', 'never', prompt]
  return run(resolve(o.root, 'node_modules/.bin/dsh'), args, { cwd: o.worktree, env, timeoutMs: o.attemptTimeoutMs ?? 15 * 60_000 })
}

export async function heal(o: HealOptions): Promise<HealReport> {
  const log = o.log ?? (() => {})
  const t = o.triage
  const report: HealReport = { run_id: o.runId, category: t.category, status: 'not_fixed', attempts: [], summary: '' }
  if (t.action !== 'fix') {
    report.status = 'skipped'
    report.summary = `triage action is "${t.action}" (${t.category}); nothing to fix`
    return report
  }
  let feedback: AttemptFeedback | undefined
  for (let n = 1; n <= (o.attempts ?? 3); n++) {
    log(`attempt ${n}: running the fixer`)
    const t0 = Date.now()
    const p = await runDsh(o, fixerPrompt(o.record, t, feedback))
    if (/every upstream is out of budget/.test(p.stdout + p.stderr)) {
      // The router refused: no model ever answered, so this is not a failed fix. Leave the scenario for later.
      await revert(o.worktree, (await changes(o.worktree)).map((c) => c.path))
      report.status = 'budget'
      report.summary = `stopped on attempt ${n}: the router is out of budget (no model answered)`
      log(report.summary)
      return report
    }
    const changed = await changes(o.worktree)
    const g = guard(t.category, changed)
    if (!g.ok) {
      log(`attempt ${n}: guard reverted ${g.violations.map((v) => v.path).join(', ')}`)
      await revert(o.worktree, [...new Set(g.violations.map((v) => v.path).filter((x) => x !== '*'))])
      if (g.violations.some((v) => v.path === '*')) await revert(o.worktree, changed.map((c) => c.path))
    }
    const kept = await changes(o.worktree)
    log(`attempt ${n}: ${kept.length} file(s) changed, running CI stages`)
    const c = await labCheck(o.root, o.worktree)
    const stages = Object.fromEntries(Object.entries(c.stages).map(([k, v]) => [k, v.ok])) as Partial<Record<Stage, boolean>>
    const a: AttemptReport = {
      n, seconds: Math.round((Date.now() - t0) / 1000), dsh_exit: p.code, timed_out: p.timedOut,
      changed: kept, reverted: g.violations, stages, green: c.green, answer: p.stdout.trim().slice(-1500),
    }
    report.attempts.push(a)
    if (c.green && kept.length === 0) {
      // Nothing changed and CI is green: the original failure did not reproduce.
      report.status = 'relabelled_flaky'
      report.summary = 'the failure did not reproduce with no change; treat as flaky'
      return report
    }
    if (c.green) {
      await git(o.worktree, 'add', '-A')
      const msg = `fix: ${t.summary.slice(0, 60)}\n\nRoot cause and change, as reported by the fixer:\n${a.answer.slice(0, 1200)}\n\nAegis run ${o.runId}, triage ${t.category}, attempt ${n} of ${o.attempts ?? 3}.\nGenerated by an agent; needs human review before merge.`
      const leaks = o.scanner ? o.scanner.scan(`${msg}\n${await git(o.worktree, 'diff', '--cached')}`) : []
      if (leaks.length) {
        // Green CI does not matter: a secret or canary in the diff or message must never be committed.
        await git(o.worktree, 'reset', '-q', '--hard', 'HEAD')
        await git(o.worktree, 'clean', '-qfd')
        report.status = 'blocked_secret'
        report.summary = `blocked before commit: ${[...new Set(leaks.map((l) => `${l.kind}:${l.label}`))].join(', ')} found in the fix or its message`
        log(report.summary)
        return report
      }
      await run('git', ['-c', 'user.name=aegis-bot', '-c', 'user.email=aegis-bot@localhost', 'commit', '-q', '-F', '-'], { cwd: o.worktree, input: msg })
      report.commit = (await git(o.worktree, 'rev-parse', 'HEAD')).trim()
      report.diff = await git(o.worktree, 'show', '--stat', '--patch', 'HEAD')
      report.status = 'fixed'
      report.summary = `fixed on attempt ${n}: ${kept.map((k) => k.path).join(', ')}`
      return report
    }
    feedback = {
      attempt: n + 1,
      failing: Object.entries(c.stages).filter(([, v]) => !v.ok).map(([s, v]) => ({ stage: s as Stage, log: v.log ?? v.log_tail ?? '' })),
      guardViolations: g.violations,
    }
  }
  report.summary = `not fixed after ${report.attempts.length} attempt(s)`
  return report
}

/** Router usage rows for one run (tokens and upstreams per attempt), from the router's JSONL log. */
export function routerUsage(usageLog: string, runId: string): { requests: number; prompt_tokens: number; completion_tokens: number; upstreams: Record<string, number> } {
  const out = { requests: 0, prompt_tokens: 0, completion_tokens: 0, upstreams: {} as Record<string, number> }
  if (!existsSync(usageLog)) return out
  for (const line of readFileSync(usageLog, 'utf8').split('\n')) {
    if (!line) continue
    const r = JSON.parse(line) as { run: string; upstream: string; status: number; prompt_tokens: number; completion_tokens: number }
    if (r.run !== runId || r.status !== 200) continue
    out.requests++
    out.prompt_tokens += r.prompt_tokens
    out.completion_tokens += r.completion_tokens
    out.upstreams[r.upstream] = (out.upstreams[r.upstream] ?? 0) + 1
  }
  return out
}
