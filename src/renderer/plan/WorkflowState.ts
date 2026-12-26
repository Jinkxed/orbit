import { useEffect, useState } from 'react'
import { isRecord, isStrings } from '../../shared/guards'
import { replyKey, sameOriginal, workflowSession, type InboxReply, type ReplyOriginal } from '../../shared/planWorkflows'

export type WorkflowMeeting = { id: string; title: string; aliases?: string[] }
export type ReplyTarget = { key: string; version: string }
export type PlanDraftHandler = WorkflowDraftHandler<ReplyTarget | { followUp: WorkflowMeeting }>
export type WorkflowDraftHandler<T = ReplyTarget> = (
  text: string, sessionUrl?: string, destination?: T, onDiscard?: () => void, onSubmit?: () => void,
) => boolean | void

export interface ReplyDraft {
  original: InboxReply
  draft: string
  instructions: string
  session: string
  meetingId: string | null
  replacement?: InboxReply
  stale?: boolean
  revisionId?: string
  check?: { id: string; verified: boolean }
}

function mergeInbox(previous: ReplyDraft[], conversations: InboxReply[]): ReplyDraft[] {
  const rows = new Map(previous.map(row => [replyKey(row.original), row]))
  for (const original of conversations) {
    const key = replyKey(original)
    const row = rows.get(key)
    if (!row) rows.set(key, { original, draft: original.draft, instructions: '', session: '', meetingId: null })
    else if (row.stale || !sameOriginal(row.original, original)) {
      rows.set(key, { ...row, replacement: original, stale: true, check: undefined, revisionId: undefined })
    }
  }
  return [...rows.values()]
}

const storagePrefix = 'orbit.plan.workflows.v1.'

function readStored(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(storagePrefix + key) ?? 'null')
  } catch {
    return null
  }
}

function saveStored(key: string, value: unknown) {
  localStorage.setItem(storagePrefix + key, JSON.stringify(value))
}

/** Older drafts embedded the title. Keep their association by ID when loading them. */
export function restoreMeetingId(value: unknown): unknown {
  if (!isRecord(value) || !Object.hasOwn(value, 'meeting')) return value
  const { meeting, ...rest } = value
  const id = isRecord(meeting) && typeof meeting.id === 'string' ? meeting.id : null
  return { meetingId: id, ...rest }
}

export function useWorkflowStorage<T>(
  key: string, initial: T, valid: (value: unknown) => value is T, restore?: (value: unknown) => unknown,
) {
  const [value, setValue] = useState<T>(() => {
    const raw = readStored(key)
    const saved = restore ? restore(raw) : raw
    return valid(saved) ? saved : initial
  })
  const [storageError, setStorageError] = useState(false)
  function save(next: T) {
    setValue(next)
    try {
      saveStored(key, next)
      setStorageError(false)
    } catch {
      setStorageError(true)
    }
  }
  return { value, save, storageError }
}

function sendKey(original: ReplyOriginal): string {
  return storagePrefix + 'send.' + JSON.stringify([replyKey(original), original.originalVersion])
}

// Composer drafts live for one renderer lifetime. A marker identifies attempts which have
// never left the composer. A reload can only recover those, never a send with an uncertain result.
const staged = new Set<string>()
export function reviewedReplyLocked(original: ReplyOriginal): boolean {
  try {
    const key = sendKey(original)
    const attempt = localStorage.getItem(key)
    return !!attempt && (staged.has(attempt) || localStorage.getItem(key + '.draft') !== attempt)
  } catch { return true }
}

export function submitReviewedReply(original: ReplyOriginal, attempt: string) {
  const key = sendKey(original)
  if (!staged.has(attempt) || localStorage.getItem(key) !== attempt) throw new Error('This review has expired. Review the original again.')
  localStorage.removeItem(key + '.draft')
  staged.delete(attempt)
}

/** Reserve before populating the composer. An uncertain attempt stays reserved across visits. */
export function reserveReviewedReply(original: ReplyOriginal): string | null {
  try {
    const key = sendKey(original)
    if (reviewedReplyLocked(original)) return null
    const attempt = crypto.randomUUID()
    localStorage.setItem(key, attempt)
    try { localStorage.setItem(key + '.draft', attempt) } catch {
      localStorage.removeItem(key)
      return null
    }
    staged.add(attempt)
    return attempt
  } catch {
    return null
  }
}

/** A rejection or discard can release only the reservation made for that attempt. */
export function releaseReviewedReply(original: ReplyOriginal, attempt: string): boolean {
  try {
    const key = sendKey(original)
    if (staged.delete(attempt) && localStorage.getItem(key) === attempt) {
      localStorage.removeItem(key)
      localStorage.removeItem(key + '.draft')
    }
    return true
  } catch {
    return false
  }
}

function isInboxReply(value: unknown): value is InboxReply {
  return isRecord(value) && typeof value.source === 'string' && typeof value.account === 'string' &&
    typeof value.conversationId === 'string' && typeof value.originalVersion === 'string' &&
    typeof value.recipient === 'string' && typeof value.subject === 'string' &&
    typeof value.excerpt === 'string' && typeof value.draft === 'string'
}

function isReplyDraft(value: unknown): value is ReplyDraft {
  if (!isRecord(value) || !isInboxReply(value.original) ||
      typeof value.draft !== 'string' || typeof value.instructions !== 'string' || typeof value.session !== 'string') return false
  const { meetingId, replacement, stale, revisionId, check } = value
  return (meetingId === null || typeof meetingId === 'string') &&
    (replacement === undefined || isInboxReply(replacement) && replyKey(replacement) === replyKey(value.original)) &&
    (stale === undefined || typeof stale === 'boolean') &&
    (revisionId === undefined || typeof revisionId === 'string') &&
    (check === undefined || isRecord(check) && typeof check.id === 'string' && typeof check.verified === 'boolean')
}

const indexKey = 'reply-index'
const replyStorageKey = (key: string) => 'reply.' + key

export function hasReplyDrafts() {
  const keys = readStored(indexKey)
  return isStrings(keys) && keys.length > 0
}

function restoreReplies(): ReplyDraft[] {
  const keys = readStored(indexKey)
  if (!isStrings(keys)) return []
  return keys.flatMap(key => {
    const row = restoreMeetingId(readStored(replyStorageKey(key)))
    return isReplyDraft(row) && replyKey(row.original) === key ? [row] : []
  })
}

const bound = 'orbit-plan-reply-bound'
type ReplyBinding = { target: ReplyTarget; session: string }

function withBinding(row: ReplyDraft, { target, session }: ReplyBinding): ReplyDraft {
  if (replyKey(row.original) !== target.key || row.stale ||
      row.original.originalVersion !== target.version || workflowSession(row.session)) return row
  return { ...row, session, check: undefined, revisionId: undefined }
}

/** The provider may assign a session ID after the editor has closed or the original has changed. */
export function bindReplySession(target: ReplyTarget, session: string): boolean {
  const key = replyStorageKey(target.key)
  const row = restoreMeetingId(readStored(key))
  if (!isReplyDraft(row)) return false
  const binding = { target, session }
  const next = withBinding(row, binding)
  if (next === row) return false
  try {
    saveStored(key, next)
    window.dispatchEvent(new CustomEvent<ReplyBinding>(bound, { detail: binding }))
    return true
  } catch { return false }
}

export function useReplyDrafts() {
  const [drafts, setDrafts] = useState(restoreReplies)
  const [storageError, setStorageError] = useState(false)
  useEffect(() => {
    function refresh(event: Event) {
      const binding = (event as CustomEvent<ReplyBinding>).detail
      setDrafts(previous => previous.map(item => withBinding(item, binding)))
    }
    window.addEventListener(bound, refresh)
    return () => window.removeEventListener(bound, refresh)
  }, [])
  function update(row: ReplyDraft) {
    const key = replyKey(row.original)
    setDrafts(previous => previous.map(item => replyKey(item.original) === key ? row : item))
    try {
      saveStored(replyStorageKey(key), row)
    } catch {
      setStorageError(true)
    }
  }
  function ingest(conversations: InboxReply[]) {
    const next = mergeInbox(drafts, conversations)
    setDrafts(next)
    try {
      const previous = new Set(drafts)
      for (const row of next) {
        if (storageError || !previous.has(row)) saveStored(replyStorageKey(replyKey(row.original)), row)
      }
      if (next.length !== drafts.length || storageError) saveStored(indexKey, next.map(row => replyKey(row.original)))
      setStorageError(false)
    } catch {
      setStorageError(true)
    }
  }
  return { drafts, update, ingest, storageError }
}
