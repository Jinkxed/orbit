import { basename, dirname } from 'node:path'
import { finalAnswer } from '../../providers/copilot/record'
import { parseFileLines } from '../../../shared/attachments'
import { isRecord } from '../../../shared/guards'
import { withoutOrbitContext } from '../../../shared/orbitContext'
import { addShellItems, addToolCall, withFiles, type ThreadItem } from '../../../shared/thread'
import { safeLine } from '../../../shared/untrusted'
import { isoAt, itemId, parseJsonObject, TOOL_SUMMARY_MAX, type IncrementalThreadParser, type ThreadParser } from './tail'

const PATH_TOOLS = new Set(['view', 'create', 'edit', 'glob', 'grep'])

function addCopilotTool(
  items: ThreadItem[], id: string, rawName: unknown, data: Record<string, unknown>, shown: Set<string>,
): void {
  const callId = typeof data.toolCallId === 'string' && data.toolCallId ? data.toolCallId : null
  if (callId && shown.has(callId)) return
  const mcp = typeof data.mcpToolName === 'string' || typeof data.mcpServerName === 'string'
  const label = typeof data.mcpToolName === 'string' ? data.mcpToolName : rawName
  if (typeof label !== 'string') return
  const name = safeLine(label, TOOL_SUMMARY_MAX)
  if (!name) return

  // Show recognized file targets. Commands, file contents and connector inputs stay in the provider record.
  const args = data.arguments
  const path = !mcp && PATH_TOOLS.has(name) && isRecord(args) && typeof args.path === 'string' ? args.path : ''
  addToolCall(items, id, { name, summary: safeLine(path, TOOL_SUMMARY_MAX) })
  if (callId) shown.add(callId)
}

function copilotReader(path?: string): IncrementalThreadParser {
  const expectedId = path && basename(dirname(path))
  let versionSupported = false
  let round: { id: string; final: boolean; interactionId?: string } | undefined
  let answerComplete: boolean | undefined
  let completedTurnId: string | undefined
  const toolsShown = new Set<string>()

  return (lines, items) => {
    for (const line of lines) {
      const event = parseJsonObject<Record<string, unknown>>(line.text)
      if (!isRecord(event?.data) || typeof event.type !== 'string' || typeof event.id !== 'string') {
        if (round) round.final = false
        continue
      }
      const { type, data } = event
      if (line.offset === 0) versionSupported = type === 'session.start' && data.version === 1 && (!expectedId || data.sessionId === expectedId)
      if (!versionSupported) continue
      const id = itemId(event.id, line)
      const interactionId = typeof data.interactionId === 'string' && data.interactionId ? data.interactionId : undefined
      const turnId = typeof data.turnId === 'string' ? data.turnId : undefined

      if (type === 'user.message') {
        if (data.hasSubmittedTask === false || typeof data.content !== 'string') continue
        const at = isoAt(event.timestamp)
        const { text: prompt, files } = parseFileLines(withoutOrbitContext(data.content), 'start')
        const text = addShellItems(items, id, prompt, at)
        if (text || files.length) items.push({ kind: 'user', id, text, at, ...withFiles(files) })
        round = undefined
        answerComplete = false
        toolsShown.clear()
      } else if (type === 'assistant.turn_start') {
        round = turnId === undefined ? undefined : { id: turnId, final: false, interactionId }
        answerComplete = false
        toolsShown.clear()
      } else if (type === 'assistant.message') {
        const text = typeof data.content === 'string' ? data.content : ''
        const hasText = text.trim().length > 0
        if (hasText) items.push({ kind: 'assistant', id, text, at: isoAt(event.timestamp) })
        const requests = data.toolRequests
        if (Array.isArray(requests)) {
          for (const [index, request] of requests.entries()) {
            if (isRecord(request)) addCopilotTool(items, `${id}:tool${index}`, request.name, request, toolsShown)
          }
        }
        if (round && round.id === turnId && (!interactionId || !round.interactionId || round.interactionId === interactionId)) {
          round.final = finalAnswer(data) !== null
        }
      } else if (type === 'tool.execution_start') {
        addCopilotTool(items, id, data.toolName, data, toolsShown)
      } else if (type === 'assistant.turn_end' && round && round.id === turnId &&
          (!interactionId || !round.interactionId || round.interactionId === interactionId)) {
        answerComplete = round.final
        completedTurnId = round.interactionId
        round = undefined
      } else if (type === 'abort' || type === 'session.error') {
        answerComplete = false
        round = undefined
      } else if (type === 'session.resume' || type === 'session.shutdown') {
        round = undefined
        toolsShown.clear()
      }
    }

    return {
      items, taskCalls: [],
      ...(answerComplete !== undefined ? { answerComplete } : {}),
      ...(answerComplete && completedTurnId ? { completedTurnId } : {}),
    }
  }
}

/** The versioned native event record, with the same fold for a cold read and a live append. */
export const parseCopilotThread: ThreadParser = Object.assign(
  (lines: Parameters<ThreadParser>[0], path?: string) => copilotReader(path)(lines, []),
  { incremental: copilotReader },
)
