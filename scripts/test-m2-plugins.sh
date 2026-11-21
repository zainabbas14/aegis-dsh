#!/usr/bin/env bash
# Offline M2 plugin test inside dsh (mock model, no keys, no network):
#   A. the model calls the aegis_triage tool on a saved failure record and gets a category back
#   B. ci-watcher (lab source) emits two failures at boot; aegis-triage journals both
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
export DSH_HOME="${DSH_HOME:-$ROOT/.dsh-home}" MOCK_PORT="${MOCK_PORT:-18080}" AEGIS_MOCK_KEY="mock-not-a-secret"
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}" no_proxy="127.0.0.1,localhost"
export AEGIS_TRIAGE_LLM_KEY_ENV=AEGIS_NO_SUCH_KEY   # rules-only for this test
mkdir -p .tmp
REC="$ROOT/lab/captures/S25.json"
[ -f "$REC" ] || { echo "needs lab/captures/S25.json (python3 lab/lab.py capture S25)"; exit 1; }

start_mock() { MOCK_LOG="$ROOT/.tmp/mock-$1.jsonl" node scripts/mock-llm.mjs & MOCK_PID=$!; sleep 1; }
stop_mock() { kill "$MOCK_PID" 2>/dev/null || true; wait "$MOCK_PID" 2>/dev/null || true; }
trap stop_mock EXIT
dsh() { "$ROOT/node_modules/.bin/dsh" headless --patch "$ROOT/profiles/aegis.patch.yml" "$@"; }

# A. tool path
export MOCK_TOOL=aegis_triage MOCK_ARGS="{\"record_path\":\"$REC\"}"
start_mock tool
W=$(mktemp -d)
outA=$(cd "$W" && dsh --patch "$ROOT/profiles/mock.patch.yml" "Triage the failure record." 2>"$ROOT/.tmp/m2-A.stderr")
stop_mock
echo "A: $outA" | head -c 300; echo
echo "$outA" | grep -q "lint -> fix" || { echo "FAIL A: tool result not in answer"; cat .tmp/m2-A.stderr | tail -5; exit 1; }

# B. event path
export MOCK_TOOL=aegis_ping MOCK_ARGS='{"message":"watch"}'
start_mock watch
W=$(mktemp -d); mkdir -p "$W/caps"; cp lab/captures/S25.json lab/captures/S32.json "$W/caps/"
(cd "$W" && AEGIS_CAPTURES_DIR="$W/caps" AEGIS_TRIAGE_JOURNAL="$W/triage.jsonl" AEGIS_WATCH_INTERVAL_MS=600000 \
  dsh --patch "$ROOT/profiles/watch.patch.yml" --patch "$ROOT/profiles/mock.patch.yml" "Ping Aegis." >/dev/null 2>"$ROOT/.tmp/m2-B.stderr")
stop_mock
n=$(wc -l < "$W/triage.jsonl" 2>/dev/null || echo 0)
cats=$(node -e 'for (const l of require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n")) { const t=JSON.parse(l).triage; console.log(t.run_id, t.category) }' "$W/triage.jsonl" 2>/dev/null || true)
echo "B: $n journal entries"; echo "$cats"
[ "$n" -eq 2 ] && echo "$cats" | grep -q "lab-S25 lint" && echo "$cats" | grep -q "lab-S32 deps" || { echo "FAIL B"; tail -5 .tmp/m2-B.stderr; exit 1; }
echo "PASS: aegis_triage tool works in dsh; ci-watcher -> aegis-triage event path journals both failures"
