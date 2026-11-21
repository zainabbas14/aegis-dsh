/**
 * ci-watcher Cordis plugin: polls a failure source and emits `aegis/ci-failure` per new red run.
 * Config:
 *   source: 'lab' | 'github'
 *   capturesDir: lab/captures         (lab)
 *   only: [S03, ...]                  (lab, optional)
 *   repo: owner/name                  (github)
 *   branch: main                      (github, optional)
 *   tokenEnv: GITHUB_TOKEN            (github; job logs need it)
 *   intervalMs: 60000
 *   stateFile: .aegis/watcher-state.json   remembers handled GitHub run ids across restarts
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import '../common/events.js'
import { type FailureSource, GitHubActionsSource, LabSource } from './sources.js'

export const name = 'ci-watcher'

export interface Config {
  source?: 'lab' | 'github'
  capturesDir?: string
  only?: string[]
  repo?: string
  branch?: string
  tokenEnv?: string
  intervalMs?: number
  stateFile?: string
}

async function loadSeen(file: string): Promise<number[]> {
  try {
    return (JSON.parse(await readFile(file, 'utf8')) as { seen?: number[] }).seen ?? []
  } catch {
    return []
  }
}

export async function makeSource(config: Config): Promise<FailureSource> {
  if ((config.source ?? 'lab') === 'lab') {
    return new LabSource(resolve(config.capturesDir ?? 'lab/captures'), config.only)
  }
  if (!config.repo) throw new Error('ci-watcher: `repo` is required for the github source')
  return new GitHubActionsSource({
    repo: config.repo,
    branch: config.branch,
    token: process.env[config.tokenEnv ?? 'GITHUB_TOKEN'],
    seen: await loadSeen(resolve(config.stateFile ?? '.aegis/watcher-state.json')),
  })
}

export function apply(ctx: Context, config: Config = {}) {
  const interval = config.intervalMs ?? 60_000
  const stateFile = resolve(config.stateFile ?? '.aegis/watcher-state.json')
  const log = ctx.logger?.('ci-watcher')

  ctx.effect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const sourceP = makeSource(config)

    const tick = async () => {
      try {
        const source = await sourceP
        const records = await source.poll()
        for (const rec of records) ctx.emit('aegis/ci-failure', rec)
        if (source instanceof GitHubActionsSource && records.length) {
          await mkdir(dirname(stateFile), { recursive: true })
          await writeFile(stateFile, JSON.stringify({ seen: source.seenIds() }))
        }
      } catch (err) {
        log?.warn?.(`poll failed: ${(err as Error).message}`)
      }
      if (!stopped) timer = setTimeout(tick, interval)
    }
    timer = setTimeout(tick, 0)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, 'ci-watcher poll loop')
}
