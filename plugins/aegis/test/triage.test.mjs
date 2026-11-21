// node --test plugins/aegis/test  (after `npm run build`)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decideByRules, collectSignals, suspectFiles, triage } from '../lib/triage/classify.js'
import { parseDeps, parseFixtures, parseLint, parseTest, parseType } from '../lib/triage/parsers.js'
import { buildPrompt, parseVerdict } from '../lib/triage/llm.js'
import { cleanJobLog, GitHubActionsSource, LabSource } from '../lib/watcher/sources.js'

const rec = (stages, extra = {}) => ({
  run_id: 't', repo: 'r', commit_message: 'm', changed_files: ['src/auditor/rules/engine.py'], diff: '', stages, ...extra,
})
const red = (log) => ({ ok: false, rc: 1, seconds: 1, log })
const green = { ok: true, rc: 0, seconds: 1, log: '' }

test('ruff full and concise formats, and format check', () => {
  const full = 'F401 [*] `os` imported but unused\n --> src/auditor/rules/engine.py:15:8\n   |\n'
  const concise = 'src/auditor/payments.py:44:9: S101 Use of `assert` detected\n'
  const fmt = 'Would reformat: src/auditor/payments.py\n1 file would be reformatted'
  const s = parseLint(full + concise + fmt)
  assert.deepEqual(s.map((x) => [x.kind, x.code, x.file, x.line]), [
    ['ruff', 'F401', 'src/auditor/rules/engine.py', 15],
    ['ruff', 'S101', 'src/auditor/payments.py', 44],
    ['ruff-format', undefined, 'src/auditor/payments.py', undefined],
  ])
})

test('mypy errors with codes', () => {
  const s = parseType('src/auditor/auth.py:61: error: Incompatible types in assignment (expression has type "Principal", target has type "str")  [assignment]\nFound 1 error in 1 file')
  assert.equal(s.length, 1)
  assert.equal(s[0].code, 'assignment')
  assert.equal(s[0].line, 61)
})

test('pytest failures, tracebacks and marker config errors', () => {
  const log = [
    'src/auditor/rules/engine.py:212: AssertionError',
    'FAILED tests/test_rules_unit.py::test_rate_ceiling - AssertionError: assert {...} == set()',
    "'slow' not found in `markers` configuration option",
  ].join('\n')
  const s = parseTest(log)
  assert.ok(s.some((x) => x.kind === 'pytest-config'))
  assert.ok(s.some((x) => x.kind === 'pytest-failed' && x.test === 'test_rate_ceiling'))
  assert.ok(s.some((x) => x.kind === 'traceback' && x.file === 'src/auditor/rules/engine.py'))
})

test('real-world shapes: parametrized ids with spaces, conftest errors, new ruff format output', () => {
  const failed = parseTest('FAILED tests/test_config_logging.py::test_parse_api_keys_rejects[bea:clerk:x,BEA:analyst:y-duplicate principal]')
  assert.equal(failed[0].test, 'test_parse_api_keys_rejects[bea:clerk:x,BEA:analyst:y-duplicate principal]')
  const conftest = parseTest([
    "ImportError while loading conftest '/w/runs/S06/tests/conftest.py'.",
    'tests/mock_data/fixtures.py:410: in <module>',
    '    Scenario(',
    'E   pydantic_core._pydantic_core.ValidationError: 1 validation error for Scenario',
  ].join('\n'))
  assert.equal(conftest[0].kind, 'pytest-collection')
  assert.equal(conftest[0].file, 'tests/mock_data/fixtures.py')
  assert.match(conftest[0].code, /ValidationError/)
  const fmt = parseLint('unformatted: File would be reformatted\n  --> src/auditor/payments.py:47:23\n   |')
  assert.deepEqual([fmt[0].kind, fmt[0].file, fmt[0].line], ['ruff-format', 'src/auditor/payments.py', 47])
})

test('pip and fixture diff', () => {
  assert.equal(parseDeps('ERROR: No matching distribution found for mypy==2.4.99')[0].test, 'mypy==2.4.99')
  const f = parseFixtures(' tests/mock_data/generated/invoices/S01.pdf | Bin 2304 -> 2310 bytes\n 1 file changed')
  assert.equal(f[0].file, 'tests/mock_data/generated/invoices/S01.pdf')
})

test('category precedence: deps > config > type > test > lint > fixtures', () => {
  const cat = (stages) => { const r = rec(stages); const { failed, signals } = collectSignals(r); return decideByRules(r, failed, signals).category }
  assert.equal(cat({ deps: red('No matching distribution found for x==9') }), 'deps')
  assert.equal(cat({ test: red("'slow' not found in `markers` configuration option") }), 'config')
  assert.equal(cat({ type: red('a.py:1: error: bad  [misc]'), test: red('FAILED tests/t.py::x - E') }), 'type_error')
  assert.equal(cat({ lint: red('F841 Local variable `e` is assigned to but never used\n --> a.py:3:1'), test: red('FAILED tests/t.py::x - E') }), 'code_bug')
  assert.equal(cat({ lint: red('Would reformat: a.py') }), 'lint')
  assert.equal(cat({ fixtures: red(' tests/mock_data/generated/x.pdf | Bin 1 -> 2 bytes') }), 'fixtures_stale')
})

test('rerun decides flaky vs reproducible code bug', async () => {
  const r = rec({ lint: green, test: red('FAILED tests/t.py::x - AssertionError') })
  const flaky = await triage(r, { rerun: async () => true })
  assert.equal(flaky.category, 'flaky'); assert.equal(flaky.action, 'rerun'); assert.equal(flaky.reruns, 1)
  const bug = await triage(r, { rerun: async () => false })
  assert.equal(bug.category, 'code_bug'); assert.equal(bug.action, 'fix'); assert.ok(bug.confidence >= 0.9)
})

test('LLM consulted only below the threshold, and its failure keeps the rules decision', async () => {
  let calls = 0
  const llm = { model: 'fake', classify: async () => { calls++; return { category: 'config', confidence: 0.7, summary: 's', suspect_files: ['pyproject.toml'] } } }
  await triage(rec({ lint: red('Would reformat: a.py') }), { llm })
  assert.equal(calls, 0)
  const t = await triage(rec({ test: red('nothing parseable') }), { llm })
  assert.equal(calls, 1); assert.equal(t.category, 'config'); assert.equal(t.suspect_files[0], 'pyproject.toml')
  const broken = { model: 'x', classify: async () => { throw new Error('429') } }
  const k = await triage(rec({ test: red('nothing parseable') }), { llm: broken })
  assert.equal(k.category, 'code_bug'); assert.ok(k.notes.some((n) => n.includes('llm failed')))
})

test('suspects: changed source the signals point at comes first', () => {
  const r = rec({}, { changed_files: ['tests/test_x.py', 'src/a.py', 'src/b.py'] })
  const s = suspectFiles(r, [{ stage: 'type', kind: 'mypy', file: 'src/b.py', message: '' }])
  assert.equal(s[0], 'src/b.py')
})

test('LLM prompt stays small and the verdict parser is strict', () => {
  const big = rec({ test: red('FAILED tests/t.py::x - E\n' + 'noise\n'.repeat(20000)) }, { diff: 'd'.repeat(50000) })
  const { failed, signals } = collectSignals(big)
  assert.ok(buildPrompt(big, failed, signals).length < 9000)
  assert.equal(parseVerdict('ok {"category":"lint","confidence":2,"summary":"x"}').confidence, 1)
  assert.equal(parseVerdict('{"category":"nonsense"}').category, 'unknown')
  assert.throws(() => parseVerdict('no json'))
})

test('GitHub source builds a record from runs, jobs, logs and the commit', async () => {
  const routes = {
    '/repos/o/r/actions/runs?status=failure&per_page=10': { workflow_runs: [{ id: 7, head_sha: 'abc', head_branch: 'main', conclusion: 'failure' }] },
    '/repos/o/r/actions/runs/7/jobs': { jobs: [{ id: 70, name: 'checks', conclusion: 'failure', steps: [
      { name: 'Install', conclusion: 'success' }, { name: 'Lint', conclusion: 'success' },
      { name: 'Type check', conclusion: 'failure' }, { name: 'Test (SQLite + Postgres)', conclusion: 'skipped' }] }] },
    '/repos/o/r/commits/abc': { commit: { message: 'auth: annotate principal map' }, files: [{ filename: 'src/auditor/auth.py', patch: '@@ -1 +1 @@' }] },
    '/repos/o/r/actions/jobs/70/logs': '2026-11-21T10:00:00.0000000Z ##[group]Run mypy\n2026-11-21T10:00:01.0000000Z src/auditor/auth.py:61: error: Incompatible types  [assignment]\n',
  }
  const fetch = async (url) => {
    const body = routes[url.replace('https://api.github.com', '')]
    return { ok: body !== undefined, status: body ? 200 : 404, json: async () => body, text: async () => body }
  }
  const src = new GitHubActionsSource({ repo: 'o/r', token: 't', fetch })
  const [r] = await src.poll()
  assert.equal(r.run_id, 'gh-7')
  assert.equal(r.stages.type.ok, false)
  assert.equal(r.stages.lint.ok, true)
  assert.match(r.stages.type.log, /auth.py:61: error/)
  assert.equal((await triage(r)).category, 'type_error')
  assert.deepEqual(await src.poll(), [], 'a run is reported once')
  assert.equal(cleanJobLog('2026-01-01T00:00:00.1Z ##[group]Run x\n2026-01-01T00:00:00.1Z out'), 'out')
})

test('lab source replays each capture once', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(`${tmpdir()}/aegis-`)
  await writeFile(`${dir}/S01.json`, JSON.stringify(rec({ lint: red('Would reformat: a.py') }, { run_id: 'lab-S01' })))
  const src = new LabSource(dir)
  assert.equal((await src.poll()).length, 1)
  assert.equal((await src.poll()).length, 0)
})
