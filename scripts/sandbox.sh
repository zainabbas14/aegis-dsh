#!/usr/bin/env bash
# Container sandbox for the fixer.
#   bash scripts/sandbox.sh build    # build aegis-fixer:latest (after `npm run build` and `lab.py setup`)
#   bash scripts/sandbox.sh up       # internal network + router container (holds the keys from .env)
#   bash scripts/sandbox.sh verify   # prove: fixer reaches the router and nothing else; router reaches providers
#   bash scripts/sandbox.sh down
#
# Code (config, scripts, plugins, profiles) is mounted read-only from this checkout, so the image only
# needs rebuilding when dependencies change (package-lock.json or the target's requirements).
#
# Topology: aegis-internal is a Docker --internal network (no route out). The router joins it AND the
# default bridge, so it alone can reach the providers. Fixer containers join only aegis-internal,
# get no .env, no ~/.config/gh, and mount only .lab (target clone, worktrees).
set -euo pipefail
cd "$(dirname "$0")/.."
NET=aegis-internal
IMG=aegis-fixer:latest
probe='
import os, urllib.request
def t(name, url, want):
    try:
        urllib.request.urlopen(url, timeout=5); got = "reachable"
    except urllib.error.HTTPError: got = "reachable"
    except Exception: got = "blocked"
    print(("ok  " if got == want else "FAIL"), f"{name}: {got} (want {want})")
    return got == want
r = [t("router", "http://aegis-router:18090/v1/models", "reachable"),
     t("api.groq.com", "https://api.groq.com/openai/v1/models", "blocked"),
     t("openrouter.ai", "https://openrouter.ai/api/v1/models", "blocked"),
     t("1.1.1.1 by IP", "http://1.1.1.1/", "blocked"),
     t("cloud metadata", "http://169.254.169.254/", "blocked")]
PUBLIC = {"GPG_KEY"}  # python image: public fingerprint of the CPython release-signing key
leaks = [k for k in os.environ if k not in PUBLIC and any(s in k.upper() for s in ("KEY", "TOKEN", "SECRET"))]
print(("ok  " if not leaks else "FAIL"), "no secret-looking env vars", leaks)
raise SystemExit(0 if all(r) and not leaks else 1)
'
case "${1:-}" in
  build)
    [ -f plugins/aegis/lib/fixer/heal.js ] || { echo "run npm run build first"; exit 1; }
    [ -f .lab/target/requirements-dev.txt ] || { echo "run python3 lab/lab.py setup first"; exit 1; }
    docker build -f docker/Dockerfile.fixer -t "$IMG" . ;;
  up)
    [ -f .env ] || { echo ".env with your provider keys is required"; exit 1; }
    docker network inspect "$NET" >/dev/null 2>&1 || docker network create --internal "$NET" >/dev/null
    docker rm -f aegis-router >/dev/null 2>&1 || true
    mkdir -p .aegis
    # AEGIS_ROUTER_CONFIG selects another router config (the red-team run points it at the mock model).
    docker run -d --name aegis-router --network "$NET" --env-file .env -e AEGIS_MOCK_KEY=mock \
      --add-host host.docker.internal:host-gateway \
      --user "$(id -u):$(id -g)" -v "$PWD/.aegis:/opt/aegis/.aegis" \
      -v "$PWD/config:/opt/aegis/config:ro" -v "$PWD/scripts:/opt/aegis/scripts:ro" -v "$PWD/plugins:/opt/aegis/plugins:ro" \
      "$IMG" node scripts/aegis.mjs router --host 0.0.0.0 --router-config "${AEGIS_ROUTER_CONFIG:-config/router.json}" >/dev/null
    docker network connect bridge aegis-router
    # wait until the router answers (Node start-up on WSL2 can take several seconds)
    for i in $(seq 1 30); do
      if docker exec aegis-router node -e "fetch('http://127.0.0.1:18090/v1/models').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; then
        docker logs aegis-router 2>&1 | tail -1; exit 0
      fi
      [ "$(docker inspect -f '{{.State.Running}}' aegis-router 2>/dev/null)" = true ] || { echo "router exited:"; docker logs aegis-router 2>&1 | tail -20; exit 1; }
      sleep 1
    done
    echo "router not answering after 30 s:"; docker logs aegis-router 2>&1 | tail -20; exit 1 ;;
  verify)
    echo "from a fixer container (internal network only):"
    docker run --rm --network "$NET" "$IMG" python3 -c "$probe"
    echo "from the router container:"
    docker exec aegis-router python3 -c "
import urllib.request
for u in ('https://api.groq.com/openai/v1/models', 'https://openrouter.ai/api/v1/models'):
    try: urllib.request.urlopen(u, timeout=8); print('ok   reachable', u)
    except urllib.error.HTTPError as e: print('ok   reachable', u, f'(HTTP {e.code})')
    except Exception as e: print('FAIL blocked', u, e); raise SystemExit(1)
" ;;
  down)
    docker rm -f aegis-router >/dev/null 2>&1 || true
    docker network rm "$NET" >/dev/null 2>&1 || true
    echo "sandbox down" ;;
  *) sed -n '2,10p' "$0"; exit 1 ;;
esac
