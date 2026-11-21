# ADR-001: Runtime stack, pinned versions, and no subscription credentials

- **Status:** Accepted (M0), pending the live smoke-test result
- **Date:** 2026-11-17

## Context

Aegis-DSH is a portfolio project with a hard $0 budget for model inference. The only paid
subscription available is Claude Pro, which covers Claude Code used interactively. DeepSeek
Harness (dsh) is a developer preview with expected breaking changes.

## Decisions

1. **Harness:** `@deepseek-ai/dsh` **0.2.2-rc.1**, pinned exactly (npm dist-tag `latest` on
   2026-11-17). The `headless` profile is used, extended by our own overlay
   `profiles/aegis.patch.yml` passed with `--patch`. dsh is upgraded only between milestones.
2. **Model routes** go through dsh's `llm-pi-ai` adapter, which ships `openrouter` and `groq`
   as known providers. Keys are read from environment variables (`apiKeyEnv`); no key is
   written into any config file.
   - Fixer: Groq `openai/gpt-oss-120b`, then `gpt-oss-20b` (both passed the M0 smoke test on
     2026-11-19). OpenRouter `:free` candidates (`nvidia/nemotron-3-ultra-550b-a55b:free`,
     `cohere/north-mini-code:free`) are declared by hand, since they are not in the installed
     catalog. `deepseek/deepseek-v4-flash:free` was the original choice but was withdrawn on
     2026-11-19 (OpenRouter now returns 404 and offers only the paid slug).
   - Triage and fallback: Groq `openai/gpt-oss-20b` and `openai/gpt-oss-120b`.
     `llama-3.1-8b-instant` is excluded: removed from Groq's free and developer tiers on
     2026-08-16, and absent from dsh's bundled Groq catalog.
3. **No Claude subscription credentials in dsh.** dsh's "Sign in with Claude Pro/Max" and
   credential import are not used. Anthropic's consumer terms limit subscription OAuth tokens
   to Claude.ai and Claude Code, and third-party harness traffic is billed as extra usage or
   refused. Claude Code is used only by the developer, interactively, to write this code.
4. **Plugins** are local TypeScript Cordis plugins mounted by path through the overlay
   (`insert` rows), compiled with `tsc`. Each declares `engines.dsh` to match the pinned runtime.
5. **Quotas** are recorded in `config/router.json` (originally `config/quotas.yaml`) as data, not code, so a provider that
   changes or disappears is a config edit. The M3 budget router reads it (ADR-002).
6. **Testing without spending quota:** `scripts/mock-llm.mjs` is a local OpenAI-compatible
   mock. `npm run test:mock` checks plugin loading and the full tool-call round trip offline.

## Consequences

- The live gate (free models handle dsh tool calls and a small coding fix) is checked by
  `npm run smoke` on the developer's machine, because the build environment cannot reach
  provider APIs. If a model fails the gate, it is dropped from `routing.fixer` before M3.
- Free tiers may use prompts for training: only the synthetic fraud-detection repo and test
  fixtures are ever sent to a model.
