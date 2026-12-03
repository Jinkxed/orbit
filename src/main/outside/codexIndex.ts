import { join } from 'node:path'
import { isRecord } from '../../shared/guards'
import { NEWLINE } from '../providers/claude/history'
import { codexHome } from '../providers/codex/lockdown'
import type { AppTitles } from './sources/types'
import { openRecord, readToEnd, splitLines } from './thread/tail'

/**
 * Where Codex logs the names its threads are given ($CODEX_HOME/session_index.jsonl, else ~/.codex's): one JSON line
 * per naming (`id`, `thread_name`, `updated_at`), appended, so a thread renamed twice has two lines and the last one
 * is its name. A rename does not move the thread's updatedAt, so thread/list never shows it as changed; this file does.
 */
export function codexIndexPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHome(env), 'session_index.jsonl')
}

/**
 * Read only: the index's whole lines from byte `from` on. A file shorter than `from` is not the one read before (it was
 * replaced or cut), so it is read again from 0. A line still being written is left for the next read. A missing file
 * names nothing and reads as empty from 0. The last name per thread id wins; a line that is not a naming (bad JSON, or
 * no string id and thread_name) is skipped and counted.
 */
export async function readCodexIndex(path: string, from: number): Promise<AppTitles> {
  const titles = new Map<string, string>()
  const handle = await openRecord(path)
  if (!handle) return { titles, next: 0, malformed: 0 }
  try {
    const read = await readToEnd(handle, from)
    const start = read.size < from ? 0 : from
    const { buf } = start === from ? read : await readToEnd(handle, start)
    const end = buf.lastIndexOf(NEWLINE) + 1
    let malformed = 0
    for (const { text } of splitLines(buf, start, 0, end)) {
      if (!text.trim()) continue
      const entry = parseLine(text)
      if (entry) titles.set(entry.id, entry.name)
      else malformed++
    }
    return { titles, next: start + end, malformed }
  } finally {
    await handle.close()
  }
}

/** One index line as a naming, or null when it is not one. */
function parseLine(line: string): { id: string; name: string } | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(raw)) return null
  const { id, thread_name: name } = raw
  return typeof id === 'string' && id && typeof name === 'string' ? { id, name } : null
}
