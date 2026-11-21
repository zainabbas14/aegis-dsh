/**
 * Rules-first triage.
 *
 *  1. Parse every failed stage's log into Signals (no model).
 *  2. Decide a category from which stages failed and what the signals say.
 *  3. A test-stage failure that the rules call a code bug is rerun once (if a rerun hook is
 *     given) before any fixer budget is spent: if it passes, it is flaky.
 *  4. Only when the rules are unsure (confidence below `llmThreshold`) is the LLM consulted,
 *     with a small prompt. `forceLlm` sends every record to the LLM, for comparison runs.
 */
import type { Category, FailureRecord, Signal, Stage, Triage } from '../common/types.js'
import type { LlmClassifier } from './llm.js'
import { PARSERS } from './parsers.js'

export interface TriageOptions {
  /** Reruns one stage of the same commit; resolves true if it passed. */
  rerun?: (stage: Stage) => Promise<boolean>
  llm?: LlmClassifier
  llmThreshold?: number
  forceLlm?: boolean
}

const STAGE_ORDER: Stage[] = ['deps', 'lint', 'type', 'test', 'fixtures']
const isTestFile = (f: string) => /(^|\/)tests?\//.test(f) || /(^|\/)test_[^/]+\.py$/.test(f)
const isSrc = (f: string) => f.endsWith('.py') && !isTestFile(f)

export function collectSignals(rec: FailureRecord): { failed: Stage[]; signals: Signal[] } {
  const failed = STAGE_ORDER.filter((s) => rec.stages[s] && !rec.stages[s]!.ok)
  const signals = failed.flatMap((s) => PARSERS[s](rec.stages[s]!.log))
  return { failed, signals }
}

/** Rank files to edit: changed source files the signals point at, then other changed source, then the rest. */
export function suspectFiles(rec: FailureRecord, signals: Signal[]): string[] {
  const pointed = new Map<string, number>()
  for (const s of signals) if (s.file) pointed.set(s.file, (pointed.get(s.file) ?? 0) + 1)
  const changed = rec.changed_files
  const score = (f: string) =>
    (changed.includes(f) ? 4 : 0) + (pointed.has(f) ? 2 : 0) + (isSrc(f) ? 1 : 0) + Math.min(pointed.get(f) ?? 0, 5) / 10
  const files = [...new Set([...changed, ...pointed.keys()])].filter((f) => !f.startsWith('tests/mock_data/generated/'))
  return files.sort((a, b) => score(b) - score(a))
}

interface RuleDecision {
  category: Category
  confidence: number
  summary: string
  notes: string[]
}

export function decideByRules(rec: FailureRecord, failed: Stage[], signals: Signal[]): RuleDecision {
  const has = (stage: Stage, kind?: string) => signals.some((s) => s.stage === stage && (!kind || s.kind === kind))
  const notes: string[] = []
  const only = (...st: Stage[]) => failed.length === st.length && st.every((s) => failed.includes(s))

  if (failed.length === 0) return { category: 'unknown', confidence: 0.2, summary: 'no failed stage in record', notes }

  if (failed.includes('deps')) {
    const pip = signals.find((s) => s.stage === 'deps')
    return pip
      ? { category: 'deps', confidence: 0.95, summary: pip.message, notes }
      : { category: 'deps', confidence: 0.5, summary: 'dependency stage failed without a recognised pip error', notes }
  }

  if (failed.includes('test') && has('test', 'pytest-config')) {
    const c = signals.find((s) => s.kind === 'pytest-config')!
    return { category: 'config', confidence: 0.9, summary: `pytest configuration: ${c.message}`, notes }
  }

  // A type error that also breaks tests: mypy names the exact line, so it is the root cause.
  if (failed.includes('type') && has('type', 'mypy')) {
    if (failed.includes('test')) notes.push('tests also fail; treating the type error as the root cause')
    const m = signals.find((s) => s.kind === 'mypy')!
    return { category: 'type_error', confidence: failed.length > 2 ? 0.6 : 0.9, summary: `${m.file}:${m.line} ${m.message}`, notes }
  }

  if (failed.includes('test')) {
    const f = signals.filter((s) => s.kind === 'pytest-failed' || s.kind === 'pytest-error' || s.kind === 'pytest-collection')
    if (failed.includes('lint')) notes.push('lint also fails; often a symptom of the same change (e.g. an unused variable)')
    if (failed.includes('fixtures')) notes.push('generated fixtures also differ; regenerate after the code fix')
    if (f.length === 0) {
      return { category: 'code_bug', confidence: 0.4, summary: 'test stage failed but no failing test was parsed', notes }
    }
    const names = f.slice(0, 3).map((s) => s.test ?? s.file).join(', ')
    return { category: 'code_bug', confidence: 0.75, summary: `${f.length} failing test(s): ${names}${f.length > 3 ? ', ...' : ''}`, notes }
  }

  if (only('lint')) {
    const l = signals.filter((s) => s.stage === 'lint')
    if (l.length === 0) return { category: 'lint', confidence: 0.5, summary: 'lint failed without a parsed diagnostic', notes }
    const first = l[0]
    return { category: 'lint', confidence: 0.95, summary: `${l.length} lint issue(s), first: ${first.code ?? first.kind} ${first.file}`, notes }
  }

  if (only('fixtures') || (failed.includes('fixtures') && failed.every((s) => s === 'fixtures' || s === 'lint'))) {
    const n = signals.filter((s) => s.kind === 'fixture-diff').length
    return { category: 'fixtures_stale', confidence: n > 0 ? 0.85 : 0.5, summary: `${n} generated file(s) differ from a fresh build`, notes }
  }

  if (failed.includes('type')) {
    return { category: 'type_error', confidence: 0.5, summary: 'type stage failed without a parsed mypy error', notes }
  }
  return { category: 'unknown', confidence: 0.3, summary: `unrecognised combination: ${failed.join('+')}`, notes }
}

const ACTION: Record<Category, Triage['action']> = {
  code_bug: 'fix',
  type_error: 'fix',
  lint: 'fix',
  fixtures_stale: 'fix',
  config: 'fix',
  deps: 'fix',
  flaky: 'rerun',
  unknown: 'escalate',
}

export async function triage(rec: FailureRecord, opts: TriageOptions = {}): Promise<Triage> {
  const threshold = opts.llmThreshold ?? 0.6
  const { failed, signals } = collectSignals(rec)
  let d = decideByRules(rec, failed, signals)
  let method: Triage['method'] = 'rules'
  let reruns = 0
  let llmCalls = 0

  // Flaky check: one rerun before a code bug may spend fixer budget.
  if (d.category === 'code_bug' && opts.rerun) {
    reruns++
    const passed = await opts.rerun('test')
    method = 'rules+rerun'
    d = passed
      ? { ...d, category: 'flaky', confidence: 0.8, summary: `test stage passed on rerun; was: ${d.summary}` }
      : { ...d, confidence: Math.max(d.confidence, 0.9), notes: [...d.notes, 'failure reproduced on rerun'] }
  }

  let suspects = suspectFiles(rec, signals)
  if (opts.llm && (opts.forceLlm || d.confidence < threshold)) {
    llmCalls++
    try {
      const l = await opts.llm.classify(rec, failed, signals)
      d = { category: l.category, confidence: l.confidence, summary: l.summary, notes: [...d.notes, `llm (${opts.llm.model})`] }
      if (l.suspect_files.length) suspects = [...new Set([...l.suspect_files, ...suspects])]
      method = 'llm'
    } catch (err) {
      d = { ...d, notes: [...d.notes, `llm failed, kept rules decision: ${(err as Error).message}`] }
    }
  }

  return {
    run_id: rec.run_id,
    category: d.category,
    action: ACTION[d.category],
    confidence: Number(d.confidence.toFixed(2)),
    failed_stages: failed,
    signals: signals.slice(0, 50),
    suspect_files: suspects.slice(0, 8),
    summary: d.summary,
    method,
    llm_calls: llmCalls,
    reruns,
    notes: d.notes,
  }
}
