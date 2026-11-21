/** Cordis event contracts for the Aegis bundle (declaration merging). */
import type { FailureRecord, Triage } from './types.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Emitted by ci-watcher for every new red CI run. */
    'aegis/ci-failure'(record: FailureRecord): void
    /** Emitted by aegis-triage once a failure has been classified. */
    'aegis/triaged'(record: FailureRecord, triage: Triage): void
  }
}

export {}
