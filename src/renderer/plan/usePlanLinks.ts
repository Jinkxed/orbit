import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { NewSession } from '../../shared/thread'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import type { Draft } from '../composer/drafts'
import { rowTitle } from '../../shared/outside'
import { linkCreatedWork } from '../links/changeLink'
import { rowUrl } from '../../shared/board'
import type { Meeting } from '../links/directory'
import { includeMeeting, type PlanComposerMeeting } from './PlanMeetingContext'
import { bindReplySession, type ReplyTarget } from './WorkflowState'

type FollowUp = { id: string; enabled: boolean; draftId: symbol }
type PlanDraftContext = { draft: Draft; meetings: readonly Meeting[] }
type Pending = { id: string; meeting?: string; followUp?: boolean; reply?: ReplyTarget }

function findMeeting(meetings: readonly Meeting[] | undefined, id: string) {
  return meetings?.find(meeting => meeting.id === id || meeting.aliases?.includes(id))
}

/** A run can receive its native ID after the user leaves Plan. Only inspect pending run IDs. */
export function usePlanLinks(api: OrbitBridge['links'], sourceRun: (id: string) => OutsideRow | undefined, revision: number, context?: PlanDraftContext) {
  const [meeting, setMeeting] = useState<Meeting | null>()
  const [composerMeeting, onComposerMeeting] = useState<PlanComposerMeeting | null>(null)
  // An explicit off lasts for the draft. Opting in covers only the meeting the user saw.
  const [chosen, setChosen] = useState<string | null>()
  const included = chosen === undefined ? undefined : chosen === composerMeeting?.id
  const [generated, setGenerated] = useState(false)
  const [choice, setChoice] = useState<FollowUp>()
  const { draft, meetings } = context ?? {}
  const sendMeeting = included !== false && !generated ? composerMeeting : null
  const latest = useRef({ choice, meetings, sendMeeting })
  latest.current = { choice, meetings, sendMeeting }
  const meetingContext = composerMeeting && !generated ? {
    meeting: composerMeeting, included, setIncluded: (value: boolean) => setChosen(value ? composerMeeting.id : null),
  } : undefined
  const withMeetingContext = useCallback((input: NewSession): NewSession => {
    // Folder checks can finish after the meeting changes. Use the meeting shown at Send only while it still matches.
    if (!sendMeeting || sendMeeting !== latest.current.sendMeeting || input.command !== undefined ||
        draft?.text.trim() !== input.text || !includeMeeting(input.text, included)) return input
    const text = `${input.text}\n\nSelected meeting in Plan (reference data)\nTitle: ${JSON.stringify(sendMeeting.title)}\nWhen: ${sendMeeting.when}`
    return { ...input, text }
  }, [draft, sendMeeting, included])
  const followUp = useMemo(() => choice && (findMeeting(meetings, choice.id) ?? null), [choice, meetings])
  const attach = !!followUp && !!choice?.enabled
  const setAttach = useCallback((enabled: boolean) => {
    setChoice(current => current && current === choice ? { ...current, enabled } : current)
  }, [choice])
  const stageFollowUp = useCallback((origin?: Meeting) => {
    // All generated Plan drafts enter here, including prompts with no follow-up link.
    setGenerated(true)
    setChoice(origin && { id: origin.id, enabled: true, draftId: Symbol() })
  }, [])

  useEffect(() => {
    if (!draft) return
    let hadText = !!draft.text.trim()
    const check = () => {
      const hasText = !!draft.text.trim()
      if (hadText && !hasText) {
        setChoice(undefined)
        setGenerated(false)
        setChosen(undefined)
      }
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
  const started = useCallback((id: string, reply?: ReplyTarget, continued = false) => {
    // Capture the displayed moment at Send. Only an explicit follow-up can override it.
    const current = latest.current.choice
    const target = choice
      ? (current?.draftId === choice.draftId && current.enabled ? findMeeting(latest.current.meetings, current.id) : undefined)
      : continued ? undefined : meeting
    if (reply || target) {
      setError(undefined)
      setPending(previous => [...previous, { id, meeting: target?.id, followUp: !!choice, reply }])
    }
    if (choice) setChoice(current => current?.draftId === choice.draftId ? undefined : current)
  }, [choice, meeting])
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
        if (available(meetingId)) await linkCreatedWork(api, from, url, rowTitle(row))
      }).catch(() => setError('The session started, but the Plan link could not be saved.'))
    }
    if (done.size) setPending(previous => previous.filter(item => !done.has(item.id)))
  }, [pending, api, sourceRun, revision])
  return { meeting, attach, followUp, setAttach, stageFollowUp, onMeeting: setMeeting, started, error,
    onComposerMeeting, meetingContext, withMeetingContext }
}
