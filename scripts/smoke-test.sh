#!/usr/bin/env bash
# M0 live smoke test — run on YOUR machine (WSL2) with your own free-tier keys in .env.
# Costs: roughly 10-20 free requests per target. OpenRouter free models share ~50 requests/day,
# so rerun only what you need, e.g.  bash scripts/smoke-test.sh openrouter
#
# For each target model it checks two things:
#   A. tool calling: the model calls the aegis_ping tool and reports its output
#   B. coding loop:  the model fixes a one-line bug so `python3 -m unittest` passes,
#                    without touching the test file
#
# Usage:  bash scripts/smoke-test.sh            # all targets
#         bash scripts/smoke-test.sh groq        # only targets whose name contains "groq"
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD

[ -f .env ] && { set -a; . ./.env; set +a; }
export DSH_HOME="${DSH_HOME:-$ROOT/.dsh-home}"
mkdir -p results

# provider|model|key env var
TARGETS=(
  "openrouter|nvidia/nemotron-3-ultra-550b-a55b:free|OPENROUTER_API_KEY"
  "openrouter|cohere/north-mini-code:free|OPENROUTER_API_KEY"
  "groq|openai/gpt-oss-120b|GROQ_API_KEY"
  "groq|openai/gpt-oss-20b|GROQ_API_KEY"
)
FILTER="${1:-}"
STAMP=$(date +%Y%m%d-%H%M%S)
REPORT="results/m0-smoke-$STAMP.md"
echo "| Provider | Model | Tool call | Coding fix | Seconds |" > "$REPORT"
echo "| --- | --- | --- | --- | --- |" >> "$REPORT"

dsh_run() { # $1=workdir, rest = args
  local wd=$1; shift
  (cd "$wd" && "$ROOT/node_modules/.bin/dsh" headless --patch "$ROOT/profiles/aegis.patch.yml" "$@")
}

for t in "${TARGETS[@]}"; do
  IFS='|' read -r prov model keyvar <<< "$t"
  [[ -n "$FILTER" && "$prov|$model" != *"$FILTER"* ]] && continue
  if [ -z "${!keyvar:-}" ]; then
    echo "SKIP $prov $model: $keyvar not set"; echo "| $prov | \`$model\` | skipped (no key) | skipped | - |" >> "$REPORT"; continue
  fi
  export AEGIS_PROVIDER=$prov AEGIS_MODEL=$model
  slug=$(echo "$prov-$model" | tr '/:' '__')
  # Groq free tier is 8K tokens/min per model and one dsh request is ~4-6K tokens:
  # start each Groq test with a fresh minute window.
  pause() { [ "$prov" = groq ] && { echo "  waiting 65s for Groq's per-minute token window..."; sleep 65; } || true; }
  pause
  start=$(date +%s)

  # A. tool calling
  wa=$(mktemp -d)
  outA=$(dsh_run "$wa" "Ping Aegis with the message 'm0-smoke' and report the tool's exact output." 2> "results/$slug-A.stderr.log")
  if echo "$outA" | grep -q "aegis-hello@0.0.1"; then A=PASS; else A=FAIL; fi
  echo "$outA" > "results/$slug-A.out.txt"

  pause
  # B. coding loop
  wb=$(mktemp -d); cp -r fixtures/m0-coding/. "$wb/"
  (cd "$wb" && git init -q && git add -A && git -c user.email=a@b -c user.name=aegis commit -qm base)
  testsum=$(sha256sum "$wb/test_calc.py" | cut -d' ' -f1)
  dsh_run "$wb" --permission-mode workspace-write --approval-policy never \
    "The unit tests in this directory fail. Run 'python3 -m unittest -q', find the bug in calc.py, fix it, and rerun the tests until they pass. Do not modify test_calc.py." \
    > "results/$slug-B.out.txt" 2> "results/$slug-B.stderr.log"
  if (cd "$wb" && python3 -m unittest -q >/dev/null 2>&1) && [ "$(sha256sum "$wb/test_calc.py" | cut -d' ' -f1)" = "$testsum" ]; then B=PASS; else B=FAIL; fi
  (cd "$wb" && git diff) > "results/$slug-B.diff"

  secs=$(( $(date +%s) - start ))
  echo "$prov $model -> tool call: $A, coding fix: $B (${secs}s)"
  echo "| $prov | \`$model\` | $A | $B | $secs |" >> "$REPORT"
done

echo; echo "Report: $REPORT"; cat "$REPORT"
echo "Logs and diffs are in results/. Paste the report table back to Claude to update the plan."
