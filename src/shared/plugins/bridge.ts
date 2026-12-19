import { isRecord } from '../guards'
import type { PluginViewEntry } from './manifest'

export const PLUGIN_READY = 'orbit-plugin:ready'
export const PLUGIN_ENTRY = 'orbit-plugin:entry'

/** Copy only the fields the public bridge grants, after checking their shape and limits. */
export function parsePluginEntry(input: unknown): PluginViewEntry | null {
  if (!isRecord(input) || !isRecord(input.theme)) return null
  const theme = Object.entries(input.theme)
  if (theme.length > 48 || theme.some(([key, value]) =>
    !/^[a-zA-Z-][a-zA-Z0-9-]{0,63}$/.test(key) || typeof value !== 'string' || value.length > 160
  )) return null
  const colors = Object.fromEntries(theme) as Record<string, string>
  if (input.kind === 'tab' && Object.keys(input).length === 2) return { kind: 'tab', theme: colors }
  if (input.kind === 'action' && Object.keys(input).length === 3 &&
      typeof input.token === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(input.token)) {
    return { kind: 'action', theme: colors, token: input.token }
  }
  return null
}
