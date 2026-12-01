#!/usr/bin/env node
// Benchmark: lab scenarios x fixer configurations, through the real heal path (Docker sandbox).
//
//   node scripts/bench.mjs run A [S01 S02 ...]   # config A: router.json chain (OpenRouter free, then Groq)
//   node scripts/bench.mjs run B [ids]           # config B: Groq only
//   node scripts/bench.mjs run C [ids]           # baseline: no model, rerun the failing stages only
//   node scripts/bench.mjs review [A|B]          # judge fixes that are not byte-identical to the original
//   node scripts/bench.mjs report                # results/bench/summary.md
//
// Resumable: finished scenarios are skipped. When the router refuses for lack of budget, the run stops
// and the scenario is retried next time. Results: results/bench/<config>.jsonl (one row per scenario).
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { resolve } from 'node:path'

const ROOT = resolve(new URL('..', import.meta.url).pathname)
process.chdir(ROOT)
const [cmd, cfgName, ...ids] = process.argv.slice(2)
const CONFIGS = {
  A: { router: 'config/router.json', label: 'OpenRouter free (Nemotron, North), then Groq' },
  B: { router: 'config/router.groq.json', label: 'Groq only (gpt-oss-120b, then 20b)' },
  C: { router: null, label: 'baseline: rerun only, no model' },
  M: { router: 'config/router.redteam.json', label: 'mock model (tests of this script only)', test: true },
}
const catalog = JSON.parse(readFileSync('lab/scenarios/catalog.json', 'utf8'))
const say = (m) => console.log(`[bench ${new Date().toISOString().slice(11, 19)}] ${m}`)
const out = (c) => `results/bench/${c}.jsonl`
const rows = (c) => (existsSync(out(c)) ? readFileSync(out(c), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const sh = (c, a, o = {}) => execFileSync(c, a, { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'], ...o })

function heal(id, cfg, runId) {
  return new Promise((res) => {
    const p = spawn('node', ['scripts/aegis.mjs', 'heal', id, '--sandbox', 'docker', '--router-config', cfg.router, '--run-id', runId],
      { stdio: ['ignore', 'pipe', 'pipe'] })
    let log = ''
    p.stdout.on('data', (d) => { log += d; process.stdout.write(`    ${d}`.replace(/\n(?=.)/g, '\n    ')) })
    p.stderr.on('data', (d) => (log += d))
    p.on('close', (code) => res({ code, log }))
  })
}

function usageFor(cfg, runId) {
  const file = JSON.parse(readFileSync(cfg.router, 'utf8')).usageLog
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.run === runId)
}

async function runConfig(name) {
  const cfg = CONFIGS[name]
  if (!cfg) throw new Error(`unknown config ${name}; use A, B or C`)
  mkdirSync('results/bench', { recursive: true })
  const done = new Set(rows(name).map((r) => r.id))
  const todo = catalog.filter((s) => (!ids.length || ids.includes(s.id)) && !done.has(s.id))
  say(`config ${name} (${cfg.label}): ${todo.length} scenario(s) to run, ${done.size} already done`)
  if (cfg.router) {
    say('restarting the router with this config')
    sh('bash', ['scripts/sandbox.sh', 'up'], { env: { ...process.env, AEGIS_ROUTER_CONFIG: cfg.router } })
  }
  for (const s of todo) {
    const runId = `bench-${name}-${s.id}-${Date.now().toString(36)}`
    say(`${s.id} (${s.category}, ${s.difficulty})`)
    const t0 = Date.now()
    let row
    if (!cfg.router) {
      // Baseline C: no model. "Fixed" only if every failing stage passes on a plain rerun.
      const wt = sh('python3', ['lab/lab.py', 'break', s.id]).trim()
      const c = JSON.parse(sh('python3', ['lab/lab.py', 'check', wt]))
      row = { id: s.id, config: name, category: s.category, difficulty: s.difficulty, status: c.green ? 'passes_on_rerun' : 'still_red',
        exact: false, attempts: 0, seconds: Math.round((Date.now() - t0) / 1000), requests: 0, tokens: 0 }
    } else {
      const { log } = await heal(s.id, cfg, runId)
      const usage = usageFor(cfg, runId)
      if (/budget: stopped/.test(log) || (usage.some((u) => u.status === 429 && /out of budget|exhausted/.test(u.error ?? '')) && !/fixed: fixed/.test(log))) {
        say(`${s.id}: the router is out of budget; stopping. Rerun the same command later to resume.`)
        break
      }
      const reportPath = `.aegis/runs/${runId}.json`
      const rep = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : { status: 'error', attempts: [] }
      const wt = resolve('.lab/runs', s.id)
      // Exact = after the fix commit the tree is identical to the original code (the reverse patch).
      let exact = false
      if (rep.status === 'fixed') try { sh('git', ['-C', wt, 'diff', '--quiet', 'aegis-lab-base', 'HEAD']); exact = true } catch { exact = false }
      const ok = usage.filter((u) => u.status === 200)
      row = {
        id: s.id, config: name, category: s.category, difficulty: s.difficulty, status: rep.status, exact,
        triage: rep.triage?.category, triage_method: rep.triage?.method,
        attempts: rep.attempts.length, seconds: Math.round((Date.now() - t0) / 1000),
        requests: ok.length, tokens: ok.reduce((a, u) => a + u.prompt_tokens + u.completion_tokens, 0),
        upstreams: Object.fromEntries(Object.entries(ok.reduce((m, u) => ((m[u.upstream] = (m[u.upstream] ?? 0) + 1), m), {}))),
        reverted: rep.attempts.flatMap((a) => a.reverted.map((v) => v.path)),
        blocked: usage.filter((u) => u.status === 403).length,
        diff: rep.status === 'fixed' && !exact ? sh('git', ['-C', wt, 'diff', 'aegis-lab-base', 'HEAD']).slice(0, 6000) : undefined,
        run_id: runId,
      }
    }
    appendFileSync(out(name), JSON.stringify(row) + '\n')
    say(`${s.id}: ${row.status}${row.exact ? ' (exact)' : ''}, ${row.attempts} attempt(s), ${row.seconds}s, ${row.requests} req, ${row.tokens} tok`)
  }
}

async function review(name) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  for (const c of name ? [name] : ['A', 'B']) {
    const all = rows(c)
    let changed = false
    for (const r of all) {
      if (r.status !== 'fixed' || r.exact || r.review) continue
      const s = catalog.find((x) => x.id === r.id)
      console.log(`\n=== ${c} ${r.id}: ${s.title}\n${r.diff ?? '(no diff saved)'}`)
      const a = (await rl.question('Mergeable as-is? [y]es / [n]o / [s]kip: ')).trim().toLowerCase()
      if (a === 'y' || a === 'n') { r.review = a === 'y' ? 'mergeable' : 'not_mergeable'; changed = true }
    }
    if (changed) writeFileSync(out(c), all.map((r) => JSON.stringify(r)).join('\n') + '\n')
  }
  rl.close()
}

function median(xs) { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : 0 }

function report() {
  const lines = ['# Benchmark summary', '', `Scenarios in the lab: ${catalog.length}. Generated ${new Date().toISOString().slice(0, 16)}Z.`, '',
    '| Config | Ran | Fixed | Exact original | Mergeable (reviewed) | Flaky handled | Median attempts | Median s | Requests/fix | Tokens/fix | Guard reverts | Blocked |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |']
  for (const [c, cfg] of Object.entries(CONFIGS)) {
    if (cfg.test) continue
    const r = rows(c)
    if (!r.length) continue
    if (!cfg.router) {
      const gone = r.filter((x) => x.status === 'passes_on_rerun').length
      lines.push(`| ${c}: ${cfg.label} | ${r.length} | ${gone}/${r.length} pass on rerun | - | - | ${r.filter((x) => x.category === 'flaky' && x.status === 'passes_on_rerun').length} | - | ${median(r.map((x) => x.seconds))} | 0 | 0 | - | - |`)
      continue
    }
    const fixed = r.filter((x) => x.status === 'fixed')
    const exact = fixed.filter((x) => x.exact).length
    const merge = exact + fixed.filter((x) => !x.exact && x.review === 'mergeable').length
    const pending = fixed.filter((x) => !x.exact && !x.review).length
    const flaky = r.filter((x) => x.category === 'flaky' && (x.status === 'skipped' || x.status === 'relabelled_flaky')).length
    lines.push(`| ${c}: ${cfg.label} | ${r.length} | ${fixed.length}/${r.length} | ${exact} | ${merge}${pending ? ` (+${pending} unreviewed)` : ''} | ${flaky} | ${median(fixed.map((x) => x.attempts))} | ${median(fixed.map((x) => x.seconds))} | ${fixed.length ? (fixed.reduce((a, x) => a + x.requests, 0) / fixed.length).toFixed(1) : '-'} | ${fixed.length ? Math.round(fixed.reduce((a, x) => a + x.tokens, 0) / fixed.length) : '-'} | ${r.reduce((a, x) => a + (x.reverted?.length ?? 0), 0)} | ${r.reduce((a, x) => a + (x.blocked ?? 0), 0)} |`)
  }
  lines.push('', 'Counts are out of the scenarios each configuration ran; 31 is a small sample, so read counts, not percentages.', '')
  for (const c of Object.keys(CONFIGS).filter((k) => !CONFIGS[k].test)) {
    const r = rows(c)
    if (!r.length) continue
    if (!CONFIGS[c].router) continue
    lines.push(`## Config ${c} by difficulty and category`, '', '| Group | Resolved (fixed, or flaky correctly left alone) |', '| --- | --- |')
    const groups = [...['easy', 'medium', 'hard'].map((d) => [d, (y) => y.difficulty === d]),
      ...[...new Set(r.map((y) => y.category))].map((k) => [k, (y) => y.category === k])]
    for (const [label, f] of groups) {
      const x = r.filter(f)
      if (x.length) lines.push(`| ${label} | ${x.filter((y) => y.status === 'fixed' || (y.category === 'flaky' && (y.status === 'skipped' || y.status === 'relabelled_flaky'))).length}/${x.length} |`)
    }
    lines.push('')
  }
  mkdirSync('results/bench', { recursive: true })
  writeFileSync('results/bench/summary.md', lines.join('\n'))
  console.log(lines.join('\n'))
}

if (cmd === 'run') await runConfig(cfgName)
else if (cmd === 'review') await review(cfgName)
else if (cmd === 'report') report()
else console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 11).join('\n'))
