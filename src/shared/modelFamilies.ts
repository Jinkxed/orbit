import type { ModelInfo } from './models'
import { type CliProvider, isCliProvider, type Provider } from './types'

/** A model id read as its family ("opus", "sol", "hydrogen") and its version, part by part ([5, 5] for 5.5). */
interface ModelFamily {
  family: string
  version: number[]
}

/** A Claude Code model id's release date suffix ("-20251001"), which is not part of its version. */
export const CLAUDE_DATE = /-\d{8}$/

/**
 * Each provider's model id pattern, capturing the family and the version: Claude `claude-<family>-<n>[-<n>...]`,
 * Codex `gpt-<n>[.<n>...]-<family>`, Gemini `gemini-<n>[.<n>...]-<family>`.
 */
const PATTERNS: Record<Exclude<CliProvider, 'copilot'>, { pattern: RegExp; family: number; version: number; separator: string }> = {
  claude: { pattern: /^claude-([a-z]+)-(\d+(?:-\d+)*)$/, family: 1, version: 2, separator: '-' },
  codex: { pattern: /^gpt-(\d+(?:\.\d+)*)-([a-z][a-z0-9-]*)$/, family: 2, version: 1, separator: '.' },
  gemini: { pattern: /^gemini-(\d+(?:\.\d+)*)-([a-z][a-z0-9-]*)$/, family: 2, version: 1, separator: '.' },
}

/**
 * The model's family and version from its id, by its provider's naming. A Claude id's date suffix is dropped, so
 * `claude-haiku-4-5-20251001` is Haiku 4.5. Null for an id outside the provider's pattern (`codex-auto-review`), and
 * for the dot, which has no versions.
 */
export function parseModelId(provider: Provider, id: string): ModelFamily | null {
  if (!isCliProvider(provider) || provider === 'copilot') return null
  const { pattern, family, version, separator } = PATTERNS[provider]
  const match = pattern.exec(provider === 'claude' ? id.replace(CLAUDE_DATE, '') : id)
  return match ? { family: match[family]!, version: match[version]!.split(separator).map(Number) } : null
}

/** Compares two versions part by part, a missing part counting as 0: below zero when a is older, above when newer. */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/**
 * The models with `current` set: the newest version of each family is current, the others are not. An entry passed in
 * as not current (Codex's hidden ones) stays so and does not count, so the next newest of its family is current
 * instead. An id that does not parse is its own family, current unless passed in as not. Returns new entries, in the
 * order given.
 */
export function markCurrent(provider: CliProvider, models: ModelInfo[]): ModelInfo[] {
  const parsed = models.map((m) => (m.current === false ? null : parseModelId(provider, m.id)))
  const newest = new Map<string, { id: string; version: number[] }>()
  models.forEach((m, i) => {
    const p = parsed[i]
    if (!p) return
    const best = newest.get(p.family)
    if (!best || compareVersions(p.version, best.version) > 0) newest.set(p.family, { id: m.id, version: p.version })
  })
  return models.map((m, i) => {
    if (m.current === false) return { ...m }
    const p = parsed[i]
    return { ...m, current: p ? newest.get(p.family)?.id === m.id : true }
  })
}
