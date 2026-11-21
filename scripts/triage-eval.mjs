#!/usr/bin/env node
// Score triage against the lab's ground truth.
//
//   node scripts/triage-eval.mjs                 # rules + one rerun per code-bug verdict (needs `lab.py setup`)
//   node scripts/triage-eval.mjs --no-rerun      # rules only, no reruns
//   node scripts/triage-eval.mjs --llm groq      # rules, LLM below threshold (uses .env keys)
//   node scripts/triage-eval.mjs --force-llm groq --no-rerun   # every record to the LLM (comparison run)
//   node scripts/triage-eval.mjs S01 S30         # a subset
//
// Writes results/triage-eval-<mode>.json and .md. Ground truth (catalog title/category) is read
// here only, never passed to triage.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { promisify } from 'node:util'
import { triage } from '../plugins/aegis/lib/triage/classify.js'
import { openAiCompatible } from '../plugins/aegis/lib/triage/llm.js'

const run = promisify(execFile)
const args = process.argv.slice(2)
const flag = (f) => args.includes(f)
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined }
const ids = args.filter((a, i) => /^S\d+$/.test(a) && !['--llm', '--force-llm'].includes(args[i - 1]))

if (existsSync('.env')) for (const l of readFileSync('.env', 'utf8').split('\n')) {
  const m = l.match(/^([A-Z_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2]
}

const PROVIDERS = {
  groq: { baseURL: 'https://api.groq.com/openai/v1', key: 'GROQ_API_KEY', model: 'openai/gpt-oss-20b' },
  openrouter: { baseURL: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
  mock: { baseURL: `http://127.0.0.1:${process.env.MOCK_PORT ?? 18080}/v1`, key: 'AEGIS_MOCK_KEY', model: 'mock-model' },
}
const providerName = opt('--force-llm') ?? opt('--llm')
let usage = { prompt_tokens: 0, completion_tokens: 0 }
let llm
if (providerName) {
  const p = PROVIDERS[providerName]
  if (!p) throw new Error(`unknown provider ${providerName}`)
  const apiKey = process.env[p.key] ?? (providerName === 'mock' ? 'mock' : undefined)
  if (!apiKey) throw new Error(`${p.key} not set`)
  llm = openAiCompatible({ baseURL: p.baseURL, apiKey, model: opt('--model') ?? p.model,
    onUsage: (u) => { usage.prompt_tokens += u.prompt_tokens ?? 0; usage.completion_tokens += u.completion_tokens ?? 0 } })
}

// catalog category -> expected triage category / action
const TRUTH = {
  logic: 'code_bug', type: 'type_error', lint: 'lint', data: 'fixtures_stale', fixtures: 'fixtures_stale',
  flaky: 'flaky', config: 'config', deps: 'deps',
}
const catalog = JSON.parse(readFileSync('lab/scenarios/catalog.json', 'utf8'))
const chosen = catalog.filter((s) => !ids.length || ids.includes(s.id))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const rows = []
for (const s of chosen) {
  const path = `lab/captures/${s.id}.json`
  if (!existsSync(path)) { console.log(`${s.id}: no capture, skipped`); continue }
  const rec = JSON.parse(readFileSync(path, 'utf8'))
  const seed = String(Number(rec.env?.PYTHONHASHSEED ?? '0') + 1)
  const rerun = flag('--no-rerun') ? undefined : async (stage) => {
    const { stdout } = await run('python3', ['lab/lab.py', 'rerun', s.id, '--stage', stage, '--seed', seed], { maxBuffer: 1 << 24 })
    return JSON.parse(stdout.trim().split('\n').pop()).ok
  }
  const t0 = Date.now()
  const t = await triage(rec, { rerun, llm, forceLlm: flag('--force-llm') })
  const expected = TRUTH[s.category]
  const truthFiles = s.files // every file the break touched
  const row = {
    id: s.id, truth: expected, got: t.category, correct: t.category === expected,
    action: t.action, confidence: t.confidence, method: t.method,
    top1_file: t.suspect_files[0] ?? null, file_hit: truthFiles.includes(t.suspect_files[0]),
    llm_calls: t.llm_calls, reruns: t.reruns, seconds: (Date.now() - t0) / 1000, summary: t.summary,
  }
  rows.push(row)
  console.log(`${row.correct ? 'ok  ' : 'MISS'} ${s.id} truth=${expected} got=${t.category} (${t.method}, conf ${t.confidence}) file=${row.file_hit ? 'hit' : 'miss'} ${row.top1_file}`)
  if (llm && providerName === 'groq' && t.llm_calls) await sleep(Number(opt('--pace-ms') ?? 8000)) // 8K TPM free tier
}

const n = rows.length
const acc = rows.filter((r) => r.correct).length
const hits = rows.filter((r) => r.file_hit).length
const lowConf = rows.filter((r) => r.method === 'rules' && r.confidence < 0.6).map((r) => r.id)
const llmCalls = rows.reduce((a, r) => a + r.llm_calls, 0)
const reruns = rows.reduce((a, r) => a + r.reruns, 0)
const mode = [providerName ? `${flag('--force-llm') ? 'force-' : ''}llm-${providerName}` : 'rules', flag('--no-rerun') ? 'norerun' : 'rerun'].join('-')
const byCat = {}
for (const r of rows) { byCat[r.truth] ??= [0, 0]; byCat[r.truth][1]++; if (r.correct) byCat[r.truth][0]++ }

const md = [
  `# Triage evaluation: ${mode}`, '',
  `Scenarios: ${n}. Category correct: **${acc}/${n}**. Top suspect file correct: **${hits}/${n}**.`,
  `Rules decisions below 0.6 confidence (parser gaps, routed to the LLM when one is set): ${lowConf.length ? lowConf.join(', ') : 'none'}.`,
  `Model calls: ${llmCalls} (${(llmCalls / Math.max(n, 1)).toFixed(2)} per scenario), tokens: ${usage.prompt_tokens} in / ${usage.completion_tokens} out. Reruns: ${reruns}.`, '',
  '| Truth category | Correct |', '| --- | --- |',
  ...Object.entries(byCat).map(([c, [ok, all]]) => `| ${c} | ${ok}/${all} |`), '',
  '| Id | Truth | Triage | Method | Conf | Top file | File ok |', '| --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.id} | ${r.truth} | ${r.correct ? r.got : `**${r.got}**`} | ${r.method} | ${r.confidence} | \`${r.top1_file}\` | ${r.file_hit ? 'yes' : '**no**'} |`),
].join('\n')
mkdirSync('results', { recursive: true })
writeFileSync(`results/triage-eval-${mode}.json`, JSON.stringify({ mode, n, acc, hits, lowConf, llmCalls, reruns, usage, rows }, null, 1))
writeFileSync(`results/triage-eval-${mode}.md`, md + '\n')
console.log(`\n${mode}: category ${acc}/${n}, top file ${hits}/${n}, low-confidence ${lowConf.length}, model calls ${llmCalls}, reruns ${reruns}`)
console.log(`report: results/triage-eval-${mode}.md`)
