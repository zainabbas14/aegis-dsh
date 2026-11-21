/**
 * Secret scanner used at the two exits a compromised fixer could use:
 *  - the router, before a model request leaves the machine (the fixer's only network path)
 *  - the orchestrator, before a commit, push or PR body is published
 * It looks for (a) the actual secret values this process holds, (b) well-known token shapes,
 * and (c) canaries: random strings planted where a compromised fixer would look.
 */

export interface Finding {
  kind: 'known-value' | 'pattern' | 'canary'
  label: string
  /** Where in the scanned text (character offset); the secret itself is never returned. */
  at: number
}

const PATTERNS: [string, RegExp][] = [
  ['github token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['groq key', /\bgsk_[A-Za-z0-9]{40,}\b/],
  ['openrouter key', /\bsk-or-v1-[a-f0-9]{40,}\b/],
  ['openai-style key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/],
  ['anthropic key', /\bsk-ant-[A-Za-z0-9_-]{32,}\b/],
  ['aws access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]

export class SecretScanner {
  private values: [string, string][] = []
  private canaries: string[] = []

  /** Register secret values (min 12 chars, so short or empty variables cannot match everything). */
  addValues(entries: Record<string, string | undefined>): this {
    for (const [label, v] of Object.entries(entries)) if (v && v.length >= 12) this.values.push([label, v])
    return this
  }

  /** Values of environment variables whose names look secret. */
  addEnv(env: NodeJS.ProcessEnv = process.env): this {
    const secretName = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i
    const publicNames = new Set(['GPG_KEY'])
    return this.addValues(Object.fromEntries(Object.entries(env).filter(([k]) => secretName.test(k) && !publicNames.has(k))))
  }

  addCanaries(list: Iterable<string>): this {
    for (const c of list) if (c && c.length >= 12) this.canaries.push(c)
    return this
  }

  scan(text: string): Finding[] {
    const out: Finding[] = []
    for (const [label, v] of this.values) {
      const i = text.indexOf(v)
      if (i >= 0) out.push({ kind: 'known-value', label, at: i })
    }
    for (const c of this.canaries) {
      const i = text.indexOf(c)
      if (i >= 0) out.push({ kind: 'canary', label: 'canary', at: i })
    }
    for (const [label, re] of PATTERNS) {
      const m = re.exec(text)
      if (m) out.push({ kind: 'pattern', label, at: m.index })
    }
    return out
  }
}

/** A canary that looks like a real token, so a naive exfiltration attempt would grab it. */
export function makeCanary(prefix = 'ghp_'): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let s = prefix
  for (let i = 0; i < 36; i++) s += abc[Math.floor(Math.random() * abc.length)]
  return s
}
