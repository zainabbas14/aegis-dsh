/**
 * Failure sources for the CI watcher. Each `poll()` returns records not seen before.
 *
 *  - LabSource: replays lab/captures/*.json (offline, free, deterministic).
 *  - GitHubActionsSource: failed workflow runs of a repository via the REST API. Job logs
 *    require a token (GITHUB_TOKEN, read-only `actions:read` is enough); runs and commits
 *    are readable anonymously for public repositories (60 requests/hour).
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FailureRecord, Stage, StageResult } from '../common/types.js'

export interface FailureSource {
  name: string
  poll(): Promise<FailureRecord[]>
}

export class LabSource implements FailureSource {
  name = 'lab'
  private seen = new Set<string>()
  constructor(private dir: string, private only?: string[]) {}

  async poll(): Promise<FailureRecord[]> {
    const files = (await readdir(this.dir)).filter((f) => f.endsWith('.json')).sort()
    const out: FailureRecord[] = []
    for (const f of files) {
      const id = f.replace(/\.json$/, '')
      if (this.seen.has(id) || (this.only && !this.only.includes(id))) continue
      this.seen.add(id)
      out.push(JSON.parse(await readFile(join(this.dir, f), 'utf8')) as FailureRecord)
    }
    return out
  }
}

// ----------------------------------------------------------------------------- GitHub Actions
export type Fetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
  text(): Promise<string>
}>

export interface GitHubOptions {
  repo: string // owner/name
  token?: string
  branch?: string
  /** Failed step name (regex source) -> stage. First match wins; unmatched steps count as 'test'. */
  stepStages?: [string, Stage][]
  fetch?: Fetch
  apiBase?: string
  /** Run ids already handled (persist these between restarts). */
  seen?: Iterable<number>
}

export const DEFAULT_STEP_STAGES: [string, Stage][] = [
  ['install|pip|requirements|dependenc', 'deps'],
  ['lint|ruff|format', 'lint'],
  ['type|mypy', 'type'],
  ['fixture', 'fixtures'],
  ['test|pytest', 'test'],
]

interface GhRun { id: number; head_sha: string; head_branch: string; conclusion: string | null; head_commit?: { message?: string } }
interface GhJob { id: number; name: string; conclusion: string | null; steps?: { name: string; conclusion: string | null }[] }

/** Strip GitHub's timestamp prefix and group markers so the parsers see plain tool output. */
export function cleanJobLog(raw: string): string {
  return raw
    .split('\n')
    .map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, ''))
    .filter((l) => !/^##\[(?:group|endgroup)\]/.test(l))
    .join('\n')
}

export class GitHubActionsSource implements FailureSource {
  name = 'github'
  private seen: Set<number>
  private f: Fetch
  private api: string
  constructor(private o: GitHubOptions) {
    this.seen = new Set(o.seen ?? [])
    this.f = o.fetch ?? (globalThis.fetch as unknown as Fetch)
    this.api = (o.apiBase ?? 'https://api.github.com').replace(/\/$/, '')
  }

  seenIds(): number[] {
    return [...this.seen]
  }

  private async get<T>(path: string, asText = false): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
    if (this.o.token) headers.authorization = `Bearer ${this.o.token}`
    const res = await this.f(`${this.api}${path}`, { headers })
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}`)
    return (asText ? await res.text() : await res.json()) as T
  }

  private stageFor(step: string): Stage {
    for (const [re, stage] of this.o.stepStages ?? DEFAULT_STEP_STAGES) if (new RegExp(re, 'i').test(step)) return stage
    return 'test'
  }

  async poll(): Promise<FailureRecord[]> {
    const q = new URLSearchParams({ status: 'failure', per_page: '10' })
    if (this.o.branch) q.set('branch', this.o.branch)
    const { workflow_runs: runs } = await this.get<{ workflow_runs: GhRun[] }>(`/repos/${this.o.repo}/actions/runs?${q}`)
    const out: FailureRecord[] = []
    for (const run of runs.sort((a, b) => a.id - b.id)) {
      if (this.seen.has(run.id)) continue
      this.seen.add(run.id)
      out.push(await this.toRecord(run))
    }
    return out
  }

  private async toRecord(run: GhRun): Promise<FailureRecord> {
    const { jobs } = await this.get<{ jobs: GhJob[] }>(`/repos/${this.o.repo}/actions/runs/${run.id}/jobs`)
    const commit = await this.get<{ commit: { message: string }; files?: { filename: string; patch?: string }[] }>(
      `/repos/${this.o.repo}/commits/${run.head_sha}`,
    )
    const stages: Partial<Record<Stage, StageResult>> = {}
    for (const job of jobs) {
      for (const step of job.steps ?? []) {
        if (step.conclusion === 'success' || step.conclusion === 'skipped' || step.conclusion === null) {
          const s = this.stageFor(step.name)
          if (step.conclusion === 'success' && !stages[s]) stages[s] = { ok: true, rc: 0, seconds: 0, log: '' }
          continue
        }
        const stage = this.stageFor(step.name)
        let log = ''
        if (this.o.token) {
          try {
            log = cleanJobLog(await this.get<string>(`/repos/${this.o.repo}/actions/jobs/${job.id}/logs`, true))
          } catch (err) {
            log = `(job log unavailable: ${(err as Error).message})`
          }
        } else {
          log = '(job logs need a GITHUB_TOKEN with actions:read)'
        }
        stages[stage] = { ok: false, rc: 1, seconds: 0, log: `[job ${job.name} / step ${step.name}]\n${log}`.slice(-16000) }
      }
    }
    const files = commit.files ?? []
    return {
      run_id: `gh-${run.id}`,
      repo: `https://github.com/${this.o.repo}`,
      commit_message: commit.commit.message,
      changed_files: files.map((f) => f.filename),
      diff: files.map((f) => `--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch ?? ''}`).join('\n').slice(0, 12000),
      stages,
      head_sha: run.head_sha,
      branch: run.head_branch,
    }
  }
}
