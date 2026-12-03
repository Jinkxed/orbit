import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { HandoffPacket } from '../../shared/types'
import { stmt } from './db'

/** Records the packet a step was started with, and the items Chad removed in the preview. */
export function saveHandoff(
  db: DatabaseSync,
  h: { stepId: string; fromRunId: string; packet: HandoffPacket; removed: { decisionIds: string[]; versionIds: string[] } },
): string {
  const id = randomUUID()
  stmt(db, 'INSERT INTO handoffs (id, step_id, from_run_id, packet, removed, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id, h.stepId, h.fromRunId, JSON.stringify(h.packet), JSON.stringify(h.removed), Date.now(),
  )
  return id
}
