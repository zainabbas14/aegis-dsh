# Aegis-DSH

A self-healing CI agent for ML services, built as DeepSeek Harness (dsh) plugins and run at
$0 marginal cost on free model tiers. **Status: M0 (feasibility).**

## M0 contents

| Path | What it is |
| --- | --- |
| `plugins/hello-tool/` | Hello-world Cordis plugin that registers the `aegis_ping` tool |
| `profiles/aegis.patch.yml` | Overlay for dsh's `headless` profile: OpenRouter + Groq routes, default model, plugin mount |
| `profiles/mock.patch.yml` | Test-only overlay that points dsh at a local mock model |
| `scripts/mock-llm.mjs` | OpenAI-compatible mock server (no network, no keys) |
| `scripts/test-mock.sh` | Offline end-to-end test of the plugin and tool-call loop |
| `scripts/smoke-test.sh` | Live M0 gate on free models (tool calling + a one-line bug fix) |
| `fixtures/m0-coding/` | The tiny buggy Python module the smoke test asks the model to fix |
| `config/quotas.yaml` | Free-tier budgets per provider (verify in your consoles) |
| `docs/adr/ADR-001-stack-and-credentials.md` | Stack, pinned versions, credential policy |

## Run it (WSL2 Ubuntu)

```bash
npm run setup        # checks Node 22+, installs bubblewrap, npm ci, builds the plugin, creates .env
npm run test:mock    # offline: expect "PASS: plugin loaded, tool offered, called, result returned"
# add OPENROUTER_API_KEY and GROQ_API_KEY to .env (free keys, no card)
npm run smoke        # live gate; writes a results table to results/m0-smoke-<time>.md
```

Run one target only: `bash scripts/smoke-test.sh groq`.

Ad-hoc task with the plugin mounted:

```bash
set -a; . ./.env; set +a
npx dsh headless --patch ./profiles/aegis.patch.yml "Ping Aegis and report the result."
AEGIS_PROVIDER=groq AEGIS_MODEL=openai/gpt-oss-120b npx dsh headless --patch ./profiles/aegis.patch.yml "..."
```

## Rules

- No Claude subscription credentials in dsh (ADR-001).
- No real or employer code is sent to free models; only this repo's synthetic fixtures.
- dsh stays pinned at `0.2.2-rc.1` until the milestone is closed.
