import { isAbsolute } from 'node:path'
import { isFile, withFileLines, type UserMessage } from '../../../shared/attachments'
import { SLASH_NAME, type ReportedCommand } from '../../../shared/commands'
import { isRecord, isUuid } from '../../../shared/guards'
import type { ModelInfo } from '../../../shared/models'
import { loadAttachments } from '../../attachments'
import { reportedCommands } from '../common'
import { JsonRpcError } from '../jsonrpc'

export const COPILOT_FLAGS = ['--no-auto-update', '--disable-client-telemetry', '--sync-session=off']
export const COPILOT_NAMESPACE = 'github.com/copilot'
export const COPILOT_DEFAULT = 'copilot-default'
export const AGENT_MODE = 'https://agentclientprotocol.com/protocol/session-modes#agent'
export const MANUAL_REQUIRED = 'Copilot CLI did not confirm Agent mode with Manual permissions. Check its permissions in Terminal and retry.'
export const SIGN_IN = 'Sign in to GitHub Copilot CLI by running `copilot login` in Terminal, then retry in Orbit.'

export const object = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {}

export function isAuthError(error: unknown): boolean {
  return error instanceof Error && (
    (error instanceof JsonRpcError && error.code === -32000 && /auth/i.test(error.message)) ||
    /not logged in|not signed in|not authenticated|unauthenticated|authentication (?:is )?required|\bcopilot login\b|sign[ -]in required|log[ -]in required/i.test(error.message)
  )
}

export function nativeModel(id: string): string | undefined {
  if (id === COPILOT_DEFAULT) return undefined
  if (id.startsWith('copilot:') && id.length > 'copilot:'.length) return id.slice('copilot:'.length)
  throw new Error('Choose a GitHub Copilot CLI model in Orbit.')
}

/** Copilot uses UUIDs for its local sessions. The same id goes to the CLI and the local record reader. */
export const validSessionId = isUuid

export function configOption(options: unknown, id: string): Record<string, unknown> {
  if (!Array.isArray(options)) return {}
  const matches = options.filter(isRecord).filter(o => o.id === id && o.type === 'select')
  return matches.length === 1 ? matches[0]! : {}
}

export function offers(option: Record<string, unknown>, value: string): boolean {
  return Array.isArray(option.options) && option.options.some(o => isRecord(o) && o.value === value)
}

export function modelsFrom(options: unknown, models: unknown): ModelInfo[] | null {
  const listed = configOption(options, 'model').options
  const discovered = object(models).availableModels
  const entries = Array.isArray(listed) ? listed : Array.isArray(discovered) ? discovered : null
  if (!entries) return null
  const found = new Map<string, ModelInfo>()
  found.set(COPILOT_DEFAULT, { id: COPILOT_DEFAULT, provider: 'copilot', label: 'Copilot Default' })
  for (const entry of entries.filter(isRecord)) {
    const model = entry.value ?? entry.modelId
    const state = object(entry._meta).copilotEnablement
    if (typeof model !== 'string' || !model || (state != null && state !== 'enabled')) continue
    const id = `copilot:${model}`
    const label = typeof entry.name === 'string' && entry.name.trim() ? entry.name : model
    found.set(id, { id, provider: 'copilot', label })
  }
  return [...found.values()]
}

// ACP advertises terminal commands that grant permissions, configure MCP, and share sessions.
// Only these verified commands are exposed and sent as ACP slash commands.
const NATIVE_COMMANDS = new Set(['compact', 'context', 'rename', 'usage'])
export const isSafeCommand = (name: string): boolean => NATIVE_COMMANDS.has(name)
export const safeCommands = (list: unknown): ReportedCommand[] | null =>
  reportedCommands(list)?.filter(command => isSafeCommand(command.name)) ?? null

const leadingCommand = new RegExp('^\\s*/(' + SLASH_NAME + ')(?=\\s|$)')
export const slashName = (message: UserMessage): string | undefined =>
  leadingCommand.exec(message.text)?.[1] ?? message.command?.name

export async function promptBlocks(message: UserMessage, vision: boolean): Promise<unknown[]> {
  const images = message.images.filter(image => !isFile(image))
  if (images.length && !vision) throw new Error('This Copilot CLI connection does not support image attachments.')
  const loaded = images.length ? await loadAttachments(images) : []
  const text = withFileLines(message.text, message.images)
  return [
    ...(text ? [{ type: 'text', text }] : []),
    ...loaded.map(image => ({ type: 'image', mimeType: image.mediaType, data: image.data })),
  ]
}

export function editPaths(value: Record<string, unknown>): string[] {
  const paths = Array.isArray(value.locations) ? value.locations.map(p => object(p).path) : []
  const input = object(value.rawInput)
  return [...new Set([...paths, input.fileName, input.path].filter((p): p is string => typeof p === 'string' && isAbsolute(p)))]
}
