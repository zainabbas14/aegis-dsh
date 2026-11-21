/**
 * aegis-triage Cordis plugin.
 *  - Listens for `aegis/ci-failure`, triages, appends to a JSONL journal, emits `aegis/triaged`.
 *  - Registers the `aegis_triage` tool so an agent can triage a saved failure record.
 * Config (patch row `config:`):
 *   llm: { baseURL, apiKeyEnv, model }   optional; without it triage is rules-only
 *   llmThreshold: 0.6                    rules confidence below this consults the LLM
 *   journal: .aegis/triage.jsonl
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import '../common/events.js'
import type { FailureRecord } from '../common/types.js'
import { triage } from './classify.js'
import { type LlmClassifier, openAiCompatible } from './llm.js'

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export const name = 'aegis-triage'
export const inject = ['tools']

export interface Config {
  llm?: { baseURL: string; apiKeyEnv: string; model: string }
  llmThreshold?: number
  journal?: string
}

export function makeLlm(cfg?: Config['llm']): LlmClassifier | undefined {
  if (!cfg) return undefined
  const apiKey = process.env[cfg.apiKeyEnv]
  if (!apiKey) return undefined
  return openAiCompatible({ baseURL: cfg.baseURL, apiKey, model: cfg.model })
}

export function apply(ctx: Context, config: Config = {}) {
  const llm = makeLlm(config.llm)
  const journal = resolve(config.journal ?? '.aegis/triage.jsonl')
  const opts = { llm, llmThreshold: config.llmThreshold }

  ctx.on('aegis/ci-failure', async (rec: FailureRecord) => {
    const t = await triage(rec, opts)
    await mkdir(dirname(journal), { recursive: true })
    await appendFile(journal, JSON.stringify({ at: new Date().toISOString(), triage: t }) + '\n')
    ctx.emit('aegis/triaged', rec, t)
  })

  ctx.tools.register(defineTool({
    name: 'aegis_triage',
    description:
      'Classify a failed CI run saved as a JSON failure record (commit message, changed files, diff, per-stage logs). '
      + 'Returns category (code_bug, type_error, lint, fixtures_stale, flaky, config, deps, unknown), the recommended '
      + 'action, confidence, a summary and the files most likely to need editing.',
    parameters: {
      record_path: { type: 'string', required: true, description: 'Path to the failure record JSON file' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          category: { type: 'string', required: true },
          action: { type: 'string', required: true },
          confidence: { type: 'number', required: true },
          summary: { type: 'string', required: true },
          details: { type: 'json', required: true },
        },
      },
      render: (_args, v) => [{
        type: 'text',
        text: `${v.category} -> ${v.action} (confidence ${v.confidence}): ${v.summary}\n${JSON.stringify(v.details, null, 1)}`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const rec = JSON.parse(await readFile(resolve(args.record_path), 'utf8')) as FailureRecord
      const t = await triage(rec, opts)
      return {
        category: t.category,
        action: t.action,
        confidence: t.confidence,
        summary: t.summary,
        details: JSON.parse(JSON.stringify({
          failed_stages: t.failed_stages,
          suspect_files: t.suspect_files,
          signals: t.signals.slice(0, 12),
          method: t.method,
          notes: t.notes,
        })) as JsonValue,
      }
    },
  }))
}
