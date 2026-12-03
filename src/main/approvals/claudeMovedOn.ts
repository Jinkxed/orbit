import { stat } from 'node:fs/promises'
import { isRecord } from '../../shared/guards'
import { isMissing } from '../fsErrors'
import { parseJsonObject } from '../jsonl'
import { readLinesFrom, readTailLines, recordEnd, type RecordLine } from '../outside/thread/tail'
import type { ForwardedRequest } from './protocol'
import type { MovedOnCheck } from './server'

/** How much of the transcript's end the first check reads: the call waiting on approval is among its newest lines. */
const TAIL_BYTES = 512 * 1024

/** JSON with object keys sorted, so the hook's copy of a tool input compares equal to the transcript's. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (isRecord(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}

/**
 * Watches whether a Claude session moved past the request in its own app: its transcript holds a result for the
 * newest call of that tool with that input. The hook's input carries no tool_use_id, so the call is matched by name
 * and input; a call the transcript does not show yet has not moved on, and a transcript that is gone means the
 * session is gone. The first check reads the transcript's tail; later checks read only what was appended, and only
 * when the file's size changed.
 */
export function claudeMovedOn(request: ForwardedRequest): MovedOnCheck {
  const path = request.transcriptPath
  const want = canonical(request.input)
  let callId: string | null = null
  const results = new Set<string>()
  /** Where the next read starts (a line start), and the file size last read; null before the first check. */
  let next: number | null = null
  let seenSize = -1

  const take = (lines: RecordLine[]): void => {
    for (const line of lines) {
      const content = parseJsonObject<{ message?: { content?: unknown } }>(line.text)?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (!isRecord(block)) continue
        if (block['type'] === 'tool_use' && block['name'] === request.tool && typeof block['id'] === 'string' && canonical(block['input']) === want) {
          callId = block['id']
        } else if (block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
          results.add(block['tool_use_id'])
        }
      }
    }
  }

  return async () => {
    if (!path) return false
    let size: number
    try {
      size = (await stat(path)).size
    } catch (err) {
      if (isMissing(err)) return true
      throw err
    }
    if (next === null) {
      // Where the whole lines end, taken before the tail is read: a line past it is read again next time, and
      // reading a line twice changes nothing.
      next = await recordEnd(path)
      const tail = await readTailLines(path, TAIL_BYTES)
      if (!tail) return true
      take(tail.lines)
    } else if (size !== seenSize) {
      const read = await readLinesFrom(path, next)
      if (!read) return true
      take(read.lines)
      next = read.next
    }
    seenSize = size
    return callId !== null && results.has(callId)
  }
}
