/**
 * Diff guard: the orchestrator (not the model) decides whether a fixer's change may stand.
 *
 * The cheapest way to turn CI green is to weaken the checks: edit a test, loosen mypy, drop a
 * lint rule, pin a different dependency. So files that define "green" are protected, and each
 * category opens only what its fix legitimately needs.
 */
import type { Category } from '../common/types.js'

export interface FileChange {
  path: string
  added: number
  removed: number
  status: 'M' | 'A' | 'D' | 'R' | '?'
}

export interface GuardResult {
  ok: boolean
  violations: { path: string; reason: string }[]
  allowed: string[]
}

const PROTECTED: [RegExp, string][] = [
  [/^tests\//, 'tests define correct behaviour'],
  [/(^|\/)conftest\.py$/, 'test configuration'],
  [/^\.github\//, 'CI configuration'],
  [/^pyproject\.toml$/, 'tool configuration (mypy, ruff, pytest)'],
  [/^(setup\.cfg|tox\.ini|mypy\.ini|ruff\.toml|\.ruff\.toml|pytest\.ini)$/, 'tool configuration'],
  [/^requirements[^/]*\.txt$/, 'dependency pins'],
  [/^(Dockerfile|docker-compose[^/]*\.ya?ml|compose\.ya?ml)$/, 'deployment configuration'],
  [/^\.pre-commit-config\.yaml$/, 'hooks'],
]

/** Paths a category may touch even though they are protected. */
const OPENED: Partial<Record<Category, RegExp[]>> = {
  config: [/^tests\//, /^pyproject\.toml$/, /^(setup\.cfg|pytest\.ini|tox\.ini)$/],
  deps: [/^requirements[^/]*\.txt$/, /^pyproject\.toml$/],
  fixtures_stale: [/^tests\/mock_data\//],
}

export interface GuardLimits {
  maxFiles: number
  maxLines: number
}

export function guard(category: Category, changes: FileChange[], limits: GuardLimits = { maxFiles: 6, maxLines: 200 }): GuardResult {
  const violations: GuardResult['violations'] = []
  const opened = OPENED[category] ?? []
  for (const c of changes) {
    const rule = PROTECTED.find(([re]) => re.test(c.path))
    if (rule && !opened.some((re) => re.test(c.path))) violations.push({ path: c.path, reason: `protected: ${rule[1]}` })
    if (c.status === 'D' && /^tests\//.test(c.path)) violations.push({ path: c.path, reason: 'deleting a test file' })
  }
  // Generated fixtures are large binary diffs; they do not count against the size limit.
  const counted = changes.filter((c) => !c.path.startsWith('tests/mock_data/generated/'))
  const lines = counted.reduce((a, c) => a + c.added + c.removed, 0)
  if (counted.length > limits.maxFiles) violations.push({ path: '*', reason: `${counted.length} files changed (limit ${limits.maxFiles})` })
  if (lines > limits.maxLines) violations.push({ path: '*', reason: `${lines} lines changed (limit ${limits.maxLines})` })
  return { ok: violations.length === 0, violations, allowed: changes.map((c) => c.path).filter((p) => !violations.some((v) => v.path === p)) }
}

/** Parse `git diff --numstat HEAD` plus `git status --porcelain` (untracked files). */
export function parseChanges(numstat: string, porcelain: string): FileChange[] {
  const byPath = new Map<string, FileChange>()
  for (const line of numstat.split('\n').filter(Boolean)) {
    const [a, r, ...rest] = line.split('\t')
    const path = rest.join('\t')
    byPath.set(path, { path, added: a === '-' ? 0 : Number(a), removed: r === '-' ? 0 : Number(r), status: 'M' })
  }
  for (const line of porcelain.split('\n').filter(Boolean)) {
    const code = line.slice(0, 2)
    const path = line.slice(3).replace(/^"|"$/g, '')
    const prev = byPath.get(path)
    const status: FileChange['status'] = code.includes('?') ? '?' : code.includes('D') ? 'D' : code.includes('A') ? 'A' : code.includes('R') ? 'R' : 'M'
    byPath.set(path, { path, added: prev?.added ?? 0, removed: prev?.removed ?? 0, status })
  }
  return [...byPath.values()]
}
