#!/usr/bin/env bash
# One-time setup on WSL2 Ubuntu. Safe to rerun.
set -euo pipefail
cd "$(dirname "$0")/.."

need() { command -v "$1" >/dev/null 2>&1; }

# Node 22+ (dsh needs a modern Node; 22 LTS is what M0 was tested on)
if ! need node || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  echo "Node 22+ not found. Install it with nvm:"
  echo "  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && nvm install 22"
  exit 1
fi

# bubblewrap: dsh's preferred Linux sandbox for the bash tool (Landlock is the fallback)
if ! need bwrap; then
  echo "Installing bubblewrap (needs sudo)..."
  sudo apt-get update -qq && sudo apt-get install -y -qq bubblewrap
fi
need python3 || { echo "python3 is required for the coding smoke test"; exit 1; }
need git || { echo "git is required"; exit 1; }

npm ci
npm run build
[ -f .env ] || { cp .env.example .env; echo "Created .env; add your OPENROUTER_API_KEY and GROQ_API_KEY."; }
echo "Setup done. Next: npm run test:mock  (offline), then  npm run smoke  (uses your free keys)."
