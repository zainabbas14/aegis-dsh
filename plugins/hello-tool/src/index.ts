/**
 * aegis-hello: the M0 hello-world Cordis plugin.
 *
 * Proves three things before any real plugin is written:
 *  1. a local TypeScript plugin can be mounted into a dsh profile through a patch file,
 *  2. it can inject the `tools` service and register a model-facing tool,
 *  3. a model on a free provider actually calls that tool (checked by scripts/smoke-test.sh).
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'aegis-hello'
export const inject = ['tools']

export const PLUGIN_VERSION = '0.0.1'

export function apply(ctx: Context) {
  ctx.tools.register(defineTool({
    name: 'aegis_ping',
    description:
      'Health check for the Aegis plugin bundle. Call it when asked to ping Aegis. '
      + 'Returns the message you send plus the plugin name and version.',
    parameters: {
      message: { type: 'string', required: true, description: 'Any short text to echo back' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          echo: { type: 'string', required: true },
          plugin: { type: 'string', required: true },
          version: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `aegis_ping ok: echo="${value.echo}" plugin=${value.plugin}@${value.version}`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return { echo: args.message, plugin: name, version: PLUGIN_VERSION }
    },
  }))
}
