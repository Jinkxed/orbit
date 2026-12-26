import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { eventFile, finalAnswer } from './record'
import { isRecord, isUuid, trimmedText } from '../../../shared/guards'
import { parseFileLines } from '../../../shared/attachments'
import { withoutDelegation } from '../../../shared/orbitContext'
import { NEWLINE } from '../../byteLines'
import { isMissing } from '../../fsErrors'
import type { ProviderHistory, ProviderHistoryTurn } from '../types'

const HEADER_BYTES = 64 * 1024
const CHUNK_BYTES = 256 * 1024
const TAIL_BYTES = 2 * 1024 * 1024
// Darwin's O_NOFOLLOW_ANY protects ancestors too and replaces O_NOFOLLOW.
const NOFOLLOW = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW

interface SessionEvent {
  type: string
  id: string
  at: string | null
  data: Record<string, unknown>
  origin: string | null
}

function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function parseEvent(line: Buffer): SessionEvent | null {
  let event: unknown
  try { event = JSON.parse(line.toString('utf8')) } catch { return null }
  if (!isRecord(event) || typeof event.type !== 'string' || typeof event.id !== 'string' || !isRecord(event.data)) return null
  return { type: event.type, id: event.id, at: timestamp(event.timestamp), data: event.data,
    origin: trimmedText(event.__copilotOriginatingMessageId) }
}

async function readBytes(file: FileHandle, start: number, end: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(end - start)
  const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
  if (bytesRead !== buffer.length) throw new Error('Copilot history changed while reading')
  return buffer
}

/** Walk whole lines from the snapshot's end. A writer can be between writes at either edge of the window. */
async function* recentEvents(file: FileHandle, head: Buffer, start: number, end: number, signal?: AbortSignal) {
  // Usually two MiB is enough. A single large tool result can push the opening prompt out of
  // that page, so extend only until that turn's prompt, with a hard cap on damaged records.
  const usualFloor = Math.max(start, end - TAIL_BYTES)
  const floor = Math.max(start, end - 8 * TAIL_BYTES)
  let foundPrompt = false
  // Keep fragments in reverse order so even a large result is copied only once.
  let carry: Buffer[] = []
  let terminated = false
  while (end > floor) {
    signal?.throwIfAborted()
    if (end <= usualFloor && foundPrompt) break
    const offset = Math.max(floor, end - CHUNK_BYTES)
    const chunk = end <= head.length ? head.subarray(offset, end) : await readBytes(file, offset, end)
    signal?.throwIfAborted()
    let right = chunk.length
    for (let left = chunk.lastIndexOf(NEWLINE); left >= 0; left = left === 0 ? -1 : chunk.lastIndexOf(NEWLINE, left - 1)) {
      if (terminated && (carry.length || left + 1 < right)) {
        const part = chunk.subarray(left + 1, right)
        const event = parseEvent(carry.length ? Buffer.concat([part, ...carry.reverse()]) : part)
        if (carry.length) carry = []
        if (event?.type === 'user.message' && !event.origin && event.data.hasSubmittedTask !== false) foundPrompt = true
        yield event
        if (offset < usualFloor && foundPrompt) return
      }
      terminated = true
      right = left
    }
    if (terminated && right > 0) carry.push(chunk.subarray(0, right))
    if (offset === start && carry.length) yield parseEvent(Buffer.concat(carry.reverse()))
    end = offset
  }
}

function turnId(event: SessionEvent): string {
  // The CLI's data.turnId is a model round counter that restarts at zero for each interaction.
  return trimmedText(event.data.interactionId) ?? event.id
}

function reachesMark(event: SessionEvent, through: string | number): boolean {
  if (event.type !== 'user.message' || event.origin !== null || event.data.hasSubmittedTask === false || typeof event.data.content !== 'string') return false
  return typeof through === 'number' ? event.at !== null && Date.parse(event.at) < through : turnId(event) === through
}

interface Interaction {
  turn: ProviderHistoryTurn
  id: string | null
  messageId: string | null
  round: { id: string; answer: string | null } | null
}

function interrupted(interaction: Interaction | null): void {
  if (interaction?.turn.status === 'in_progress') interaction.turn.status = 'interrupted'
}

function historyFrom(events: (SessionEvent | null)[], header: SessionEvent): ProviderHistory {
  const history: ProviderHistory = { turns: [], lastActivityAt: header.at, precision: 'ms',
    startedAt: timestamp(header.data.startTime) ?? header.at }
  const seen = new Set<string>([header.id])
  let current: Interaction | null = null

  for (const event of events.reverse()) {
    if (!event) {
      if (current?.round) current.round.answer = null
      continue
    }
    const { type, id, at, data, origin } = event
    if (seen.has(id)) continue
    seen.add(id)
    if (at && (!history.lastActivityAt || at > history.lastActivityAt)) history.lastActivityAt = at
    if (type === 'session.model_change' || type === 'session.resume') {
      const model = trimmedText(type === 'session.model_change' ? data.newModel : data.selectedModel)
      if (model) history.model = model
    }
    if (type === 'session.shutdown' || type === 'session.resume') {
      interrupted(current)
      current = null
    }

    const interactionId = trimmedText(data.interactionId)
    if (type === 'user.message') {
      if (data.hasSubmittedTask === false || typeof data.content !== 'string') continue
      const { text } = parseFileLines(withoutDelegation(data.content), 'start')
      if (origin !== null) {
        if (current && current.messageId === origin) {
          // An injected steer can have a new interaction id while belonging to the original prompt.
          current.id = interactionId
          current.round = null
          const turn = current.turn
          turn.steeredText = text
          turn.steeredAt = at
          turn.status = 'in_progress'
          turn.assistantFinal = null
          turn.endedAt = null
          if (at) turn.lastAt = at
        }
        continue
      }
      interrupted(current)
      const requestId = trimmedText(data.clientTurnId)
      const turn: ProviderHistoryTurn = { turnId: turnId(event), ...(requestId && { requestId }), userText: text,
        status: 'in_progress', assistantFinal: null, startedAt: at, endedAt: null, lastAt: at }
      history.turns.push(turn)
      current = { turn, id: interactionId, messageId: trimmedText(data.messageId), round: null }
      continue
    }
    if (!current || (interactionId !== null && current.id !== null && interactionId !== current.id)) continue

    const { turn } = current
    const roundId = trimmedText(data.turnId)
    if (type === 'assistant.turn_start' && roundId !== null) {
      current.round = { id: roundId, answer: null }
      turn.status = 'in_progress'
      turn.assistantFinal = null
      turn.endedAt = null
    } else if (type === 'assistant.message' && current.round && current.round.id === roundId) {
      const model = trimmedText(data.model)
      if (model) history.model = model
      // Text accompanying a tool call is progress. A finished round with a final answer is recoverable.
      current.round.answer = finalAnswer(data)
    } else if (type === 'assistant.turn_end' && current.round && current.round.id === roundId) {
      const { answer } = current.round
      current.round = null
      if (answer !== null) {
        turn.status = 'completed'
        turn.assistantFinal = answer
        turn.endedAt = at
      }
    } else if (type === 'abort' || type === 'session.error') {
      current.round = null
      turn.status = type === 'abort' ? 'interrupted' : 'failed'
      turn.assistantFinal = null
      turn.endedAt = at
    }
    if (at && (turn.status === 'in_progress' || at === turn.endedAt) && (!turn.lastAt || at > turn.lastAt)) turn.lastAt = at
  }
  return history
}

/** Read one versioned CLI event log without loading a session or opening any other profile files. */
export async function readCopilotHistory(nativeRef: string, signal?: AbortSignal, through?: string | number, home?: string): Promise<ProviderHistory | null> {
  signal?.throwIfAborted()
  if (!isUuid(nativeRef) || nativeRef.length !== 36) return null
  let file: FileHandle
  try {
    const path = await eventFile(nativeRef, home)
    signal?.throwIfAborted()
    file = await open(path, READ_FLAGS)
  } catch (error) {
    signal?.throwIfAborted()
    if (isMissing(error)) return null
    throw error
  }
  try {
    signal?.throwIfAborted()
    const info = await file.stat()
    if (!info.isFile()) throw new Error('Copilot history is not a regular file')
    const head = await readBytes(file, 0, Math.min(info.size, HEADER_BYTES))
    signal?.throwIfAborted()
    const newline = head.indexOf(NEWLINE)
    const header = newline < 0 ? null : parseEvent(head.subarray(0, newline))
    if (header?.type !== 'session.start' || header.data.sessionId !== nativeRef || header.data.version !== 1) {
      throw new Error('Invalid or unsupported Copilot history header')
    }
    const events: (SessionEvent | null)[] = []
    for await (const event of recentEvents(file, head, newline + 1, info.size, signal)) {
      events.push(event)
      if (through !== undefined && event && reachesMark(event, through)) break
    }
    signal?.throwIfAborted()
    return historyFrom(events, header)
  } finally {
    await file.close()
  }
}
