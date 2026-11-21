/**
 * Deterministic log parsers. Each turns one tool's output into Signals; none calls a model.
 * Formats covered: ruff (full and concise), ruff format --check, mypy, pytest -q, pip, git diff --stat.
 */
import type { Signal, Stage } from '../common/types.js'

const RUFF_FULL = /^([A-Z]+\d+) (.+)\n\s+--> (.+?):(\d+):(\d+)/gm
const RUFF_CONCISE = /^(.+?\.py):(\d+):(\d+): ([A-Z]+\d+) (.+)$/gm
const RUFF_FORMAT = /^Would reformat: (.+)$/gm
const RUFF_FORMAT_FULL = /^unformatted: .*\n\s+--> (.+?):(\d+):(\d+)/gm
const MYPY = /^(.+?\.py):(\d+): error: (.+?)(?:\s+\[([a-z-]+)\])?$/gm
// Test ids may contain spaces inside parametrize brackets: take everything up to ' - ' or the line end.
const PYTEST_FAILED = /^FAILED (.+?\.py)::(.+?)(?: - (.*))?$/gm
const PYTEST_CONFTEST = /^ImportError while loading conftest '(.+?)'/gm
const PYTEST_COLLECT = /^ERROR collecting (\S+)/gm
const PYTEST_E_LINE = /^E\s+([\w.]*(?:Error|Exception))(?::\s*(.*))?$/gm
const PY_FRAME = /^(\S+\.py):(\d+): in /gm
const PYTEST_ERROR = /^ERROR (.+?)(?:::(\S+?))?(?: - (.*))?$/gm
const PYTEST_MARKER = /'([\w-]+)' not found in `markers` configuration option/g
const PYTEST_USAGE = /^(?:ERROR: usage:|pytest: error:|INTERNALERROR>)(.*)$/gm
const TRACEBACK = /^(\S+\.py):(\d+): (\w*(?:Error|Exception|Exit))\b/gm
const PIP_MISSING = /(?:No matching distribution found for|Could not find a version that satisfies the requirement) (\S+)/g
const PIP_CONFLICT = /ResolutionImpossible|conflicting dependencies/g
const DIFF_STAT = /^ (\S.*?) +\| +(?:\d+|Bin)/gm

function* all(re: RegExp, text: string): Generator<RegExpExecArray> {
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    yield m
    if (m[0].length === 0) re.lastIndex++
  }
}

export function parseLint(log: string): Signal[] {
  const out: Signal[] = []
  for (const m of all(RUFF_FULL, log)) {
    out.push({ stage: 'lint', kind: 'ruff', code: m[1], message: m[2], file: m[3], line: Number(m[4]) })
  }
  for (const m of all(RUFF_CONCISE, log)) {
    out.push({ stage: 'lint', kind: 'ruff', code: m[4], message: m[5], file: m[1], line: Number(m[2]) })
  }
  for (const m of all(RUFF_FORMAT_FULL, log)) {
    out.push({ stage: 'lint', kind: 'ruff-format', message: 'file needs formatting', file: m[1], line: Number(m[2]) })
  }
  for (const m of all(RUFF_FORMAT, log)) {
    out.push({ stage: 'lint', kind: 'ruff-format', message: 'file needs formatting', file: m[1] })
  }
  return out
}

export function parseType(log: string): Signal[] {
  const out: Signal[] = []
  for (const m of all(MYPY, log)) {
    out.push({ stage: 'type', kind: 'mypy', file: m[1], line: Number(m[2]), message: m[3], code: m[4] })
  }
  return out
}

export function parseTest(log: string): Signal[] {
  const out: Signal[] = []
  for (const m of all(PYTEST_MARKER, log)) {
    out.push({ stage: 'test', kind: 'pytest-config', code: 'unknown-marker', message: `marker '${m[1]}' is not registered` })
  }
  for (const m of all(PYTEST_USAGE, log)) {
    out.push({ stage: 'test', kind: 'pytest-config', code: 'usage', message: m[1].trim() })
  }
  // Collection-time failures: no test ran, the error is raised while importing conftest or a module.
  const conftest = [...all(PYTEST_CONFTEST, log)].map((m) => m[1])
  const collecting = [...all(PYTEST_COLLECT, log)].map((m) => m[1])
  if (conftest.length || collecting.length) {
    const err = [...all(PYTEST_E_LINE, log)][0]
    const frames = [...all(PY_FRAME, log)].map((m) => ({ file: m[1].replace(/^.*?\/(?=(?:src|tests)\/)/, ''), line: Number(m[2]) }))
    const deepest = frames.at(-1)
    out.push({
      stage: 'test', kind: 'pytest-collection', code: err?.[1] ?? 'CollectionError',
      message: (err?.[2] ?? `error while collecting ${conftest[0] ?? collecting[0]}`).slice(0, 300),
      file: deepest?.file ?? collecting[0], line: deepest?.line,
    })
  }
  for (const m of all(PYTEST_FAILED, log)) {
    out.push({ stage: 'test', kind: 'pytest-failed', file: m[1], test: m[2], message: m[3] ?? '' })
  }
  for (const m of all(PYTEST_ERROR, log)) {
    if (m[1].startsWith('collecting') || m[1].includes(' ')) continue
    out.push({ stage: 'test', kind: 'pytest-error', file: m[1], test: m[2], message: m[3] ?? '' })
  }
  for (const m of all(TRACEBACK, log)) {
    out.push({ stage: 'test', kind: 'traceback', file: m[1], line: Number(m[2]), message: m[3] })
  }
  return out
}

export function parseDeps(log: string): Signal[] {
  const out: Signal[] = []
  for (const m of all(PIP_MISSING, log)) {
    out.push({ stage: 'deps', kind: 'pip', code: 'no-matching-distribution', message: `cannot resolve ${m[1]}`, test: m[1] })
  }
  for (const _ of all(PIP_CONFLICT, log)) {
    out.push({ stage: 'deps', kind: 'pip', code: 'conflict', message: 'dependency conflict' })
    break
  }
  return out
}

export function parseFixtures(log: string): Signal[] {
  const out: Signal[] = []
  for (const m of all(DIFF_STAT, log)) {
    out.push({ stage: 'fixtures', kind: 'fixture-diff', file: m[1].trim(), message: 'generated file differs from a fresh build' })
  }
  return out
}

export const PARSERS: Record<Stage, (log: string) => Signal[]> = {
  lint: parseLint,
  type: parseType,
  test: parseTest,
  deps: parseDeps,
  fixtures: parseFixtures,
}
