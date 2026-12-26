import type { DatabaseSync } from 'node:sqlite'
import type { NonSessionKind, WorkRelation } from '../../shared/linkedWork'
import { orbitUrl, parseOrbitTarget, parseOrbitUrl, type OrbitLink } from '../../shared/orbitLinks'
import { CLOSED_LIST_MS } from '../../shared/todos'
import { isProvider } from '../../shared/types'
import { existingObjectUrl, objectKey } from './linkedWork'
import { stmt } from './sqlite'

type ObjectNeighbor = { kind: NonSessionKind; id: string; label: string }
type SessionNeighbor = { provider: string | null; ref: string | null; label: string }

const LIVE_TASK = `t.deleted_at IS NULL AND
  (t.state = 'open' OR (t.state = 'done' AND t.closed_at >= $closedSince))`

const SESSION_REMINDERS = `SELECT 'reminder' AS kind, id, 'Reminder' AS label FROM reminders WHERE link = $link AND due_at > $now`

// The unary + removes column affinity so SQLite can seek the JSON expression index.
const FROM_SESSION = `
  SELECT 'task' AS kind, t.id, 'Created' AS label
    FROM todos t WHERE t.source_provider = $provider AND t.source_ref = $ref AND ${LIVE_TASK}
  UNION ALL
  SELECT 'task', t.id, 'Sent task'
    FROM runs r CROSS JOIN todos t ON t.run_id = r.id
    WHERE r.provider = $provider AND r.native_ref = $ref AND t.sent_at IS NOT NULL AND ${LIVE_TASK}
  UNION ALL
  ${SESSION_REMINDERS}
  UNION ALL
  SELECT 'shift', s.id, 'Ran in'
    FROM runs r CROSS JOIN shift_items i
      ON i.run_id = coalesce((SELECT lead_id FROM delegation_workers WHERE run_id = r.id), r.id)
    CROSS JOIN shift_runs s ON s.id = i.shift_run_id
    WHERE r.provider = $provider AND r.native_ref = $ref AND i.removed_at IS NULL
  UNION ALL
  SELECT 'agent', m.agent_id, 'Managed by'
    FROM runs r CROSS JOIN managed_runs m ON json_extract(m.binding, '$.runId') = +r.id
    WHERE r.provider = $provider AND r.native_ref = $ref
  UNION ALL
  SELECT 'agent', m.agent_id, 'Managed by'
    FROM runs r CROSS JOIN managed_attempts a ON a.run_id = r.id
    CROSS JOIN managed_runs m ON m.agent_id = a.agent_id
    WHERE r.provider = $provider AND r.native_ref = $ref AND a.after_seq IS NOT NULL`

const TASK_SESSIONS = `
  SELECT t.source_provider AS provider, t.source_ref AS ref, 'Created by' AS label
    FROM todos t WHERE t.id = $id AND ${LIVE_TASK}
  UNION ALL
  SELECT r.provider, r.native_ref, 'Sent to'
    FROM todos t CROSS JOIN runs r ON r.id = t.run_id
    WHERE t.id = $id AND t.sent_at IS NOT NULL AND ${LIVE_TASK}`

const TASK_REMINDERS = `
  SELECT 'reminder' AS kind, r.id, 'Reminder' AS label
    FROM todos t CROSS JOIN reminders r ON r.task_id = t.id
    WHERE t.id = $id AND r.due_at > $now AND ${LIVE_TASK}`

const SHIFT_SESSIONS = `
  SELECT r.provider, r.native_ref AS ref, 'Ran' AS label
    FROM shift_runs s CROSS JOIN shift_items i ON i.shift_run_id = s.id
    CROSS JOIN runs r ON r.id = i.run_id
    WHERE s.id = ?1 AND i.removed_at IS NULL
  UNION ALL
  SELECT r.provider, r.native_ref, 'Ran'
    FROM shift_runs s CROSS JOIN shift_items i ON i.shift_run_id = s.id
    CROSS JOIN delegation_workers w ON w.lead_id = i.run_id CROSS JOIN runs r ON r.id = w.run_id
    WHERE s.id = ?1 AND i.removed_at IS NULL`

// The binding outlives the ten retained attempts. An attempt attached before dispatch does not establish a relation.
const AGENT_SESSIONS = `
  SELECT r.provider, r.native_ref AS ref, 'Ran' AS label
    FROM managed_runs m CROSS JOIN runs r ON r.id = json_extract(m.binding, '$.runId')
    WHERE m.agent_id = ?1 AND json_type(m.binding, '$.runId') = 'text'
  UNION ALL
  SELECT r.provider, r.native_ref, 'Ran'
    FROM managed_runs m CROSS JOIN managed_attempts a ON a.agent_id = m.agent_id
    CROSS JOIN runs r ON r.id = a.run_id
    WHERE m.agent_id = ?1 AND a.after_seq IS NOT NULL`

function sessionState(db: DatabaseSync, { provider, ref }: OrbitLink) {
  return stmt(db, `SELECT coalesce(
    (SELECT state FROM external_sessions WHERE provider = ?1 AND native_ref = ?2),
    (SELECT 'run' FROM runs WHERE provider = ?1 AND native_ref = ?2 LIMIT 1)
  ) AS state`).get(provider, ref)?.state
}

/** Read the live, authoritative neighbors of one desktop address. */
export function workRelations(db: DatabaseSync, url: string): WorkRelation[] {
  const target = typeof url === 'string' && parseOrbitTarget(url)
  if (!target) return []

  const now = Date.now()
  const closedSince = now - CLOSED_LIST_MS
  let objects: ObjectNeighbor[] = []
  let sessions: SessionNeighbor[] = []
  if (target.kind === 'session') {
    const state = sessionState(db, target)
    if (!state) return []
    // Pending reminders retain their explicit original-session link after dismissal.
    const link = orbitUrl(target)
    objects = (state === 'dismissed'
      ? stmt(db, SESSION_REMINDERS).all({ link, now })
      : stmt(db, FROM_SESSION).all({ provider: target.provider, ref: target.ref, link, now, closedSince })) as ObjectNeighbor[]
  } else {
    if (target.kind !== 'task' && target.kind !== 'shift' && target.kind !== 'agent' && target.kind !== 'reminder') return []
    const id = objectKey(db, url)
    if (!id) return []
    switch (target.kind) {
      case 'task':
        sessions = stmt(db, TASK_SESSIONS).all({ id, closedSince }) as SessionNeighbor[]
        objects = stmt(db, TASK_REMINDERS).all({ id, now, closedSince }) as ObjectNeighbor[]
        break
      case 'shift':
        sessions = stmt(db, SHIFT_SESSIONS).all(id) as SessionNeighbor[]
        break
      case 'agent':
        sessions = stmt(db, AGENT_SESSIONS).all(id) as SessionNeighbor[]
        break
      case 'reminder': {
        const row = stmt(db, `SELECT r.link, t.id AS task FROM reminders r
          LEFT JOIN todos t ON t.id = r.task_id AND ${LIVE_TASK}
          WHERE r.id = $id AND r.due_at > $now`).get({ id, now, closedSince }) as
          { link: string; task: string | null } | undefined
        if (!row) return []
        const link = parseOrbitUrl(row.link)
        if (link) sessions = [{ ...link, label: 'Reminder for' }]
        if (row.task) objects = [{ kind: 'task', id: row.task, label: 'Reminder for' }]
        break
      }
    }
  }

  const relations = new Map<string, WorkRelation>()
  const add = (url: string | null, label: string) => {
    if (url) relations.set(JSON.stringify([url, label]), { url, label })
  }
  for (const object of objects) add(existingObjectUrl(db, object.kind, object.id), object.label)
  const available = new Map<string, boolean>()
  for (const { provider, ref, label } of sessions) {
    if (!isProvider(provider) || !ref) continue
    const link = { kind: 'session', provider, ref } as const
    const address = orbitUrl(link)
    if (!address) continue
    let present = available.get(address)
    if (present === undefined) {
      const state = sessionState(db, link)
      present = !!state && (state !== 'dismissed' || target.kind === 'reminder')
      available.set(address, present)
    }
    if (present) add(address, label)
  }
  return [...relations.values()]
}
