/** Shared contracts between the CI watcher, triage, and (from M3) the fixer. */

export type Stage = 'lint' | 'type' | 'test' | 'fixtures' | 'deps'

export interface StageResult {
  ok: boolean
  rc: number
  seconds: number
  /** Combined command output; may be truncated in the middle by the source. */
  log: string
}

/** One red CI run, as a CI agent would see it. Carries no ground truth. */
export interface FailureRecord {
  run_id: string
  repo: string
  commit_message: string
  changed_files: string[]
  /** Unified diff of the failing commit (may be truncated). */
  diff: string
  env?: Record<string, string>
  stages: Partial<Record<Stage, StageResult>>
  /** Set by sources that know them (GitHub): the failing commit and its branch. */
  head_sha?: string
  branch?: string
}

export type Category =
  | 'code_bug' // behaviour regression caught by tests
  | 'type_error' // static type check
  | 'lint' // lint or formatting
  | 'fixtures_stale' // generated artefacts out of date
  | 'flaky' // test failure that does not reproduce
  | 'config' // test-runner or tool configuration
  | 'deps' // dependency resolution
  | 'unknown'

export type Action = 'fix' | 'rerun' | 'escalate' | 'skip'

/** A single fact pulled out of a log by a parser. */
export interface Signal {
  stage: Stage
  kind: string // e.g. 'ruff', 'ruff-format', 'mypy', 'pytest-failed', 'pytest-config', 'traceback', 'pip', 'fixture-diff'
  message: string
  file?: string
  line?: number
  code?: string
  test?: string
}

export interface Triage {
  run_id: string
  category: Category
  action: Action
  /** 0..1, how sure the deciding method is. Below the threshold, the LLM is consulted. */
  confidence: number
  failed_stages: Stage[]
  signals: Signal[]
  /** Most likely files to edit, best first. */
  suspect_files: string[]
  summary: string
  method: 'rules' | 'rules+rerun' | 'llm'
  llm_calls: number
  reruns: number
  notes: string[]
}
