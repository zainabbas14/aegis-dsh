#!/usr/bin/env bash
# Offline end-to-end test: dsh headless + aegis-hello plugin + mock OpenAI-compatible model.
# Passes when the model is offered `aegis_ping`, calls it, and the final answer contains the tool output.
set -euo pipefail
cd "$(dirname "$0")/.."

export DSH_HOME="${DSH_HOME:-$PWD/.dsh-home}"
export MOCK_PORT="${MOCK_PORT:-18080}"
export MOCK_LOG="$PWD/.tmp/mock-requests.jsonl"
export AEGIS_MOCK_KEY="mock-not-a-secret"
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="$NO_PROXY"
mkdir -p .tmp && : > "$MOCK_LOG"

node scripts/mock-llm.mjs & MOCK_PID=$!
trap 'kill $MOCK_PID 2>/dev/null || true' EXIT
sleep 1

WORK=$(mktemp -d)
out=$(cd "$WORK" && npx --prefix "$OLDPWD" dsh headless \
  --patch "$OLDPWD/profiles/aegis.patch.yml" --patch "$OLDPWD/profiles/mock.patch.yml" \
  "Ping Aegis and report the result." 2>"$OLDPWD/.tmp/stderr.log") || {
  echo "FAIL: dsh exited non-zero"; cat .tmp/stderr.log; exit 1; }

echo "final answer: $out"
grep -q '"name":"aegis_ping"' "$MOCK_LOG" || { echo "FAIL: aegis_ping was not offered to the model"; exit 1; }
grep -q '"role":"tool"' "$MOCK_LOG" || { echo "FAIL: no tool result was sent back to the model"; exit 1; }
echo "$out" | grep -q 'hello from mock' || { echo "FAIL: final answer lacks the tool output"; exit 1; }
echo "$out" | grep -q 'aegis-hello@0.0.1' || { echo "FAIL: final answer lacks plugin version"; exit 1; }
echo "PASS: plugin loaded, tool offered, called, result returned ($(wc -l < "$MOCK_LOG") model requests)"
