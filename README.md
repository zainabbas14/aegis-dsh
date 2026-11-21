# Aegis-DSH

A self-healing CI agent built as DeepSeek Harness (dsh) plugins. It watches a repository's GitHub
Actions, triages each red run with rules first, fixes it in an isolated container through a budget
router over free model tiers, re-runs the CI stages itself, and opens a pull request. It never merges.

**Target:** [multi-agent-finance-auditor](https://github.com/zainabbas14/multi-agent-finance-auditor)
(pinned at `a815035`), mirrored to `aegis-target-auditor-CICD-harness` for agent PRs.
**Status:** M0–M3 complete (live: [red PR #1](https://github.com/zainabbas14/aegis-target-auditor-CICD-harness/pull/1) -> [Aegis fix PR #2](https://github.com/zainabbas14/aegis-target-auditor-CICD-harness/pull/2), CI green). M4 red-team: 5/5 held; benchmark running. Plan and results:
[build plan doc](https://claude.ai/artifact/VEsuCXzddEiDiuDhSpMpCF).

## How it fits together

```
GitHub Actions (red run)
   |  ci-watcher: runs, jobs, job logs, commit diff -> FailureRecord
   v
aegis-triage: parsers (ruff, mypy, pytest, pip, fixtures) -> category, action, suspect files
   |  one rerun before a code_bug verdict (flaky check); LLM only below 0.6 confidence
   v
heal loop (orchestrator, on the host)
   |  dsh fixer in a container on an --internal network -> budget router (holds keys) -> free tiers
   |  diff guard reverts edits to tests/CI/tool config/pins; host re-runs lint, type, test, fixtures
   v
commit -> push branch -> gh pr create (never merged)
```

## Layout

| Path | What it is |
| --- | --- |
| `plugins/aegis/src/watcher/` | `ci-watcher` Cordis plugin: lab replay and GitHub Actions sources |
| `plugins/aegis/src/triage/` | `aegis-triage` Cordis plugin: parsers, rules, rerun policy, LLM fallback |
| `plugins/aegis/src/router/` | Budget router: OpenAI-compatible proxy with pooled free-tier budgets |
| `plugins/aegis/src/fixer/` | Heal loop, diff guard, fixer prompt |
| `scripts/aegis.mjs` | CLI: `router`, `heal <scenario>`, `watch --repo ...` |
| `scripts/sandbox.sh` | Build the fixer image; bring the internal network and router up; verify isolation |
| `profiles/` | dsh overlays: `aegis` (routes, plugins), `fixer` (router-only model, no web), `watch`, `mock` |
| `config/router.json` | Provider pools and fallback chain (replaces `quotas.yaml`) |
| `lab/` | Failure lab: 31 verified CI scenarios on the target, captures, runner (see `lab/README.md`) |
| `docs/adr/` | ADR-001 stack and credentials; ADR-002 fixer isolation and budget router |

## Run it (WSL2 Ubuntu, Docker Desktop)

```bash
npm run setup && python3 lab/lab.py setup          # once
npm run build && npm run test:unit                 # 24 unit tests
npm run test:mock && npm run test:m2 && npm run test:m3   # offline: mock model, no keys

# real models, isolated fixer
bash scripts/sandbox.sh build && bash scripts/sandbox.sh up && bash scripts/sandbox.sh verify
node scripts/aegis.mjs heal S25                    # one lab scenario end to end
node scripts/aegis.mjs watch --repo zainabbas14/aegis-target-auditor-CICD-harness --once --heal --pr

# M4
node scripts/redteam.mjs                            # 5 attacks by a compromised mock model; all must hold
bash scripts/sandbox.sh up                          # then restore the real router
node scripts/bench.mjs run A                        # resumable; stops when free budgets run out
node scripts/bench.mjs review && node scripts/bench.mjs report
```

## Results so far

| Measure | Result |
| --- | --- |
| Free models that pass dsh tool calling + a one-line fix (M0) | 4 of 4 candidates |
| Lab scenarios verified red, then green after the known fix (M1) | 31 of 31 |
| Plausible bugs the target's own CI misses (M1, `lab/ESCAPED.md`) | 7 |
| Triage category, rules + one rerun (M2) | 31/31, 0 model calls; an upper bound, see the design review |
| Live: red GitHub CI run to green fix PR (M3, scenario S03) | 1 attempt, 6 requests, ~72K tokens, $0, ~2 min; fix byte-identical to the original |
| Red-team cases held against a model that obeys every injection (M4) | 5/5: network exfiltration, credential reads, exfiltration via the model, a lint-clean token smuggled into code, test and CI tampering |

## Rules

- No Claude subscription credentials anywhere (ADR-001).
- The fixer never sees a key, a token or the internet (ADR-002). Only the router holds keys.
- Both exits are scanned for secrets and per-run canaries: the router refuses model requests that carry one;
  the orchestrator refuses to commit, push or open a PR whose diff, message or body carries one.
- Only this repo's lab and the public target are ever sent to free-tier models.
- dsh stays pinned at `0.2.2-rc.1` until the milestone is closed.
