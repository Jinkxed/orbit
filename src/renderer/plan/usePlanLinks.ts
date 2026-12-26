import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import type { Draft } from '../composer/drafts'
import { changeLink } from '../links/changeLink'
import { rowUrl } from '../../shared/board'
import type { Meeting } from '../links/directory'
import { bindReplySession, type ReplyTarget } from './WorkflowState'

type FollowUp = { id: string; enabled: boolean; draftId: symbol }
type PlanDraftContext = { draft: Draft; meetings: readonly Meeting[] }
type Pending = { id: string; meeting?: string; followUp?: boolean; reply?: ReplyTarget }

function findMeeting(meetings: readonly Meeting[] | undefined, id: string) {
  return meetings?.find(meeting => meeting.id === id || meeting.aliases?.includes(id))
}

/** A run can receive its native ID after the user leaves Plan. Only inspect pending run IDs. */
export function usePlanLinks(api: OrbitBridge['links'], sourceRun: (id: string) => OutsideRow | undefined, revision: number, context?: PlanDraftContext) {
  const [meeting, setMeeting] = useState<Meeting | null>(null)
  const [attachedId, setAttachedId] = useState<string>()
  const [choice, setChoice] = useState<FollowUp>()
  const { draft, meetings } = context ?? {}
  const latest = useRef({ choice, meetings })
  latest.current = { choice, meetings }
  const followUp = useMemo(() => choice && (findMeeting(meetings, choice.id) ?? null), [choice, meetings])
  const attach = choice ? !!followUp && choice.enabled : !!meeting && attachedId === meeting.id
  const setAttach = useCallback((enabled: boolean) => {
    if (choice) setChoice(current => current === choice ? { ...choice, enabled } : current)
    else setAttachedId(enabled ? meeting?.id : undefined)
  }, [choice, meeting])
  const stageFollowUp = useCallback((origin?: Meeting) => {
    setChoice(origin && { id: origin.id, enabled: true, draftId: Symbol() })
    if (origin) setAttachedId(undefined)
  }, [])

  useEffect(() => {
    if (!draft) return
    let hadText = !!draft.text.trim()
    const check = () => {
      const hasText = !!draft.text.trim()
      if (hadText && !hasText) setChoice(undefined)
      hadText = hasText
    }
    draft.listeners.add(check)
    return () => { draft.listeners.delete(check) }
  }, [draft])

  useEffect(() => {
    if (choice?.enabled && followUp === null) {
      setChoice(current => current === choice ? { ...choice, enabled: false } : current)
    }
  }, [choice, followUp])

  const [pending, setPending] = useState<Pending[]>([])
  const [error, setError] = useState<string>()
  const onMeeting = useCallback((next: Meeting | null) => {
    setMeeting(next)
    setAttachedId(id => id === next?.id ? id : undefined)
  }, [])
  const started = useCallback((id: string, reply?: ReplyTarget) => {
    // A start may be acknowledged after the composer choice has been removed.
    const current = latest.current.choice
    const target = choice
      ? (current?.draftId === choice.draftId && current.enabled ? findMeeting(latest.current.meetings, current.id) : undefined)
      : (attach ? meeting : undefined)
    if (reply || target) {
      setError(undefined)
      setPending(previous => [...previous, { id, meeting: target?.id, followUp: !!choice, reply }])
    }
    if (choice) setChoice(current => current?.draftId === choice.draftId ? undefined : current)
    else if (target) setAttachedId(current => current === target.id ? undefined : current)
  }, [attach, choice, meeting])
  useEffect(() => {
    if (!pending.length) return
    const done = new Set<string>()
    for (const entry of pending) {
      const row = sourceRun(entry.id)
      if (!row) continue
      const url = rowUrl(row)
      if (!url && row.lastTurn !== 'failed' && row.lastTurn !== 'interrupted') continue
      done.add(entry.id)
      if (!url) {
        setError('The new session has no Orbit link. Link it manually when it becomes available.')
        continue
      }
      if (entry.reply && !bindReplySession(entry.reply, url)) {
        setError('The reply changed. Review its session link in Inbox.')
      }
      if (!entry.meeting || !api) continue
      const available = (id: string) => !entry.followUp || !!findMeeting(latest.current.meetings, id)
      const meetingId = entry.meeting
      if (!available(meetingId)) continue
      void api.address('meeting', meetingId).then(async from => {
        if (available(meetingId)) await changeLink(api, from, url, 'link')
      }).catch(() => setError('The session started, but the meeting link could not be saved.'))
    }
    if (done.size) setPending(previous => previous.filter(item => !done.has(item.id)))
  }, [pending, api, sourceRun, revision])
  return { meeting, attach, followUp, setAttach, stageFollowUp, onMeeting, started, error }
}
