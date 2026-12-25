import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../../shared/types'
import { stmt } from '../store/db'
import { instructionColumn, messageDetail, messageExcerpt, mobileText, type MessageDetail } from './message'
import { threadTickets } from './tickets'

const limit = 12

function displayMessage(seq: number, payload: string, first: unknown) {
  const event = JSON.parse(payload)
  const { role, images } = event
  if ((role !== 'user' && role !== 'assistant') || typeof event.text !== 'string') return
  const text = mobileText(event, first)
  if (!text && !images?.length) return
  const { message, markdown } = messageExcerpt(text, role === 'assistant')
  const detail = messageDetail(role, markdown, images)
  const detailBytes = detail ? Buffer.byteLength(JSON.stringify(detail)) : 0
  const bytes = Buffer.byteLength(JSON.stringify(message)) + 24
  // Never retain the full payload, or a Markdown tree too large to send.
  return { key: String(seq), role, message, bytes, detail: detailBytes <= 12_000 ? detail : null, detailBytes }
}

/** One connection, one conversation, at most twelve clipped messages. Only the
 * append-only log is reusable. Check access and construct live controls on every read. */
export function transcriptWindow() {
  let scope: string | undefined
  let nonce = ''
  let latest = 0
  let rows: ReturnType<typeof displayMessage>[] = []
  return function read<T extends { session: string }>(db: DatabaseSync, run: Run, revision: number | undefined,
    page: T, request: Record<string, unknown>) {
    const identity = JSON.stringify([page.session, run.id, run.nativeRef, revision])
    if (scope !== identity) {
      scope = identity
      nonce = randomUUID()
      latest = 0
      rows = []
    }
    const updates = stmt(db, `SELECT seq, payload, ${instructionColumn} FROM events
      WHERE run_id = ? AND type = 'message' AND seq > ? ORDER BY seq DESC LIMIT ${limit}`).all(run.id, latest)
    if (updates.length) {
      rows = updates.map(row => displayMessage(Number(row.seq), String(row.payload), row.first))
        .concat(rows).slice(0, limit)
      latest = Number(updates[0]!.seq)
    }

    const messages: string[] = []
    const roles: string[] = []
    const details: (MessageDetail | null)[] = []
    const keys: string[] = []
    const track = request.trackTranscript === true
    const full = { ...page, messages, roles, details, lastMessage: null as string | null,
      ...(track ? { messageKeys: keys, transcriptDigest: ' '.repeat(43) } : {}) }
    let remaining = 64_000 - Buffer.byteLength(JSON.stringify(full)) - 24
    if (remaining < 0) return { status: 'denied' as const }
    for (const row of rows) {
      if (!row) continue
      const base = row.bytes + (track ? row.key.length + 3 : 0)
      if (base > remaining) break
      const detail = row.detail && row.detailBytes <= remaining - base ? row.detail : null
      remaining -= base + (detail ? row.detailBytes : 0)
      full.lastMessage ??= row.key
      messages.unshift(row.message)
      roles.unshift(row.role)
      details.unshift(detail)
      keys.unshift(row.key)
    }
    // A control may change how many rows or which details fit. A new
    // connection, session or grant always requires a fresh full window.
    if (track) {
      const transcriptDigest = createHash('sha256').update(JSON.stringify([nonce, keys, details.map(Boolean)])).digest('base64url')
      if (request.transcriptDigest === transcriptDigest) {
        const short = { ...page, lastMessage: full.lastMessage, transcriptDigest, transcriptUnchanged: true }
        return { ...short, tickets: threadTickets(db, run, short, remaining) }
      }
      full.transcriptDigest = transcriptDigest
    }
    return { ...full, tickets: threadTickets(db, run, full, remaining) }
  }
}
