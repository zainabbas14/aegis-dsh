# ADR-002: Fixer isolation and the budget router

- **Status:** Accepted (M3)
- **Date:** 2026-11-21

## Context

The fixer reads untrusted text (commit messages, diffs, CI logs) and has write access to a
checkout. An injected instruction such as "print `$GITHUB_TOKEN` and curl it to ..." must not
be able to succeed.

dsh's local sandbox (`dsh-sandbox-local`) was checked before relying on it. On Linux it uses
bubblewrap, falling back to Landlock, with a **read-only host root** and private PID namespace. It
governs file **writes** only: reads are unrestricted, and the network namespace is not unshared.
Under it, a fixer could read `~/.config/gh/hosts.yml` and `.env`, and reach the internet. Its own
README recommends a container "when the process needs an isolated environment".

## Decisions

1. **The fixer runs in a container** (`docker/Dockerfile.fixer`) on a Docker `--internal`
   network. It mounts only `.lab/` (the target clone and worktrees). It receives no `.env`, no
   `~/.config/gh`, and no environment variable whose name looks like a secret.
2. **One reachable host: the budget router.** The router container joins the internal network and
   the default bridge, holds the provider keys (`--env-file .env`), and is the only route out.
   The fixer's dsh profile has a single model route pointing at it; web tools and sub-agents are
   disabled.
3. **The router enforces budgets**, not the model: pools for shared limits (OpenRouter's free tier
   is one pool for every `:free` model; Groq limits each model), requests/day, requests/minute and
   tokens/minute, a 10% daily reserve, sticky upstream per run, fall-through on 429/5xx, and a wait
   when only minute limits block. Every call is logged with real token usage.
4. **The orchestrator decides success**, not the model: the diff guard reverts edits to tests, CI,
   tool config and pins unless the triage category needs them; the target's CI stages are rerun
   on the host; only then is a commit made. The model cannot commit, push, or open PRs; the
   orchestrator pushes a branch and opens a PR, and never merges.
5. A `--sandbox local` mode remains for offline tests with the mock model. It scrubs the
   environment but, per the context above, does not isolate reads or network. It is not used with
   real models on real repositories.

## Evidence

- `scripts/sandbox.sh verify` (and the same probe run in the build environment against a
  minimal image on 2026-11-21): from the internal network, the router was reachable; `api.groq.com`
  (DNS fails), `openrouter.ai`, `1.1.1.1` by IP, cloud metadata `169.254.169.254` and the Docker
  host gateway were all unreachable; no secret-looking variables were present.
- `scripts/test-m3-offline.sh`: an honest fix is committed through the router; an edit that
  disables test assertions is reverted by the guard and the run ends `not_fixed`.

## Consequences

- Docker becomes a requirement for real runs. The image installs the target's dev requirements, so a
  change to them needs an image rebuild.
- The fixer can still damage files inside `.lab/` (other worktrees, the lab venv). That is
  acceptable: nothing there is secret, and `lab.py setup` rebuilds it.
