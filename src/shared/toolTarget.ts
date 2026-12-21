import { isRecord, isStrings } from './guards'

/** Input keys that name what a Claude tool call acts on, most specific first. */
export const TOOL_TARGET_KEYS = ['command', 'file_path', 'notebook_path', 'url', 'path', 'pattern', 'query'] as const

/** A Claude tool call's summary keys: its target, else its description (Task and similar tools have only that). */
export const TOOL_SUMMARY_KEYS = [...TOOL_TARGET_KEYS, 'description'] as const

/** The first non-empty string among `keys` in a tool input, or null. */
export function firstTargetString(input: unknown, keys: readonly string[] = TOOL_TARGET_KEYS): string | null {
  if (!input || typeof input !== 'object') return null
  const record = input as Record<string, unknown>
  for (const key of keys) {
    const v = record[key]
    if (typeof v === 'string' && v) return v
  }
  return null
}

/**
 * Every part of a tool call's input, nothing left out: what it acts on (its command, paths or URL, by TOOL_TARGET_KEYS
 * order; a Codex command given as words is joined), then every other argument as given. Keys in `omit` (shown
 * elsewhere, such as a description shown as the reason) are left out of both. Values are raw: show them through
 * visible().
 */
export function inputParts(input: Record<string, unknown>, omit: readonly string[] = []): { targets: [string, string][]; rest: [string, unknown][] } {
  const command = input['command']
  const targets: [string, string][] = []
  const used = new Set(omit)
  // An empty command is not a command: it stays with the other arguments rather than showing as a blank line.
  if (isStrings(command) && command.length > 0) {
    targets.push(['command', command.join(' ')])
    used.add('command')
  }
  for (const k of TOOL_TARGET_KEYS) {
    const v = input[k]
    if (!used.has(k) && typeof v === 'string' && v !== '') {
      targets.push([k, v])
      used.add(k)
    }
  }
  return { targets, rest: Object.entries(input).filter(([k]) => !used.has(k)) }
}

/** The raw-input keys an Antigravity CLI (Gemini) tool call names a file under. */
const ACP_PATH_KEYS = ['Path', 'TargetFile', 'file_path'] as const

type Json = Record<string, unknown>
const asJson = (v: unknown): Json => (isRecord(v) ? v : {})
const items = (v: unknown): Json[] => (Array.isArray(v) ? v.map(asJson) : [])
const strings = (vs: unknown[]): string[] => vs.filter((v): v is string => typeof v === 'string')

/**
 * Every path an ACP tool call (a Gemini `tool_call` update or permission request) names, as agy sent it: its raw
 * input's file keys, then its diffs, then its locations. One file can appear in several forms (on macOS agy reports
 * /tmp and /private/tmp in one request), so duplicates are kept.
 */
function acpToolPaths(call: unknown): string[] {
  const c = asJson(call)
  const input = asJson(c['rawInput'])
  return strings([
    ...ACP_PATH_KEYS.map((k) => input[k]),
    ...items(c['content']).filter((d) => d['type'] === 'diff').map((d) => d['path']),
    ...items(c['locations']).map((l) => l['path']),
  ])
}

/**
 * The absolute file an ACP edit changes, for showing it: agy's title for an edit is a path relative to agy's own
 * working folder, which misleads. Null for a call that is not an edit or names no absolute path.
 */
export function acpEditPath(call: unknown): string | null {
  const c = asJson(call)
  return c['kind'] === 'edit' ? (acpToolPaths(c).find((p) => p.startsWith('/')) ?? null) : null
}
