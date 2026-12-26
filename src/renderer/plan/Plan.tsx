import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import { linkCreatedWork } from '../links/changeLink'
import { MeetingLinks } from '../links/MeetingLinks'
import { rowUrl } from '../../shared/board'
import type { Directory, Meeting } from '../links/directory'
import { Attention, type AttentionProps } from './Attention'
import { DayWorkspace } from './DayWorkspace'
import type { PlanDraftHandler } from './WorkflowState'
import { Workflows } from './Workflows'
import styles from './Plan.module.css'

type Reply = { text: string; url: string }
type Props = Omit<AttentionProps, 'onUseReply'> & {
  directory: Directory
  bridge: OrbitBridge
  now: number
  meetingId?: string
  onMeeting(item: Meeting | null | undefined): void
  onMeetings(items: Meeting[]): void
  meeting: Meeting | null
  attach: boolean
  /** Undefined for other drafts, null when the follow-up meeting is unavailable. */
  followUp?: Meeting | null
  setAttach(value: boolean): void
  onTaskError(message?: string): void
  onDraft: PlanDraftHandler
}

export function Plan({ directory, bridge, now, meetingId, meeting, onMeeting, onMeetings, attach, followUp, setAttach, onTaskError, onDraft, ...attention }: Props) {
  const [day, setDay] = useState<Reply>()
  const [inbox, setInbox] = useState<Reply>()
  const [error, setError] = useState('')
  const notice = useRef<HTMLParagraphElement>(null)
  const linkChoice = useRef<HTMLLabelElement>(null)
  const followUpId = followUp?.id
  useLayoutEffect(() => {
    if (followUpId) linkChoice.current?.scrollIntoView?.({ block: 'nearest' })
  }, [followUpId])
  useLayoutEffect(() => {
    if (error) notice.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error])
  const request = useRef(0)
  useEffect(() => () => { request.current++ }, [])
  const selectReply = useCallback(async (row: OutsideRow, destination: 'day' | 'workflows') => {
    const seq = ++request.current
    setError('')
    try {
      const url = rowUrl(row)
      if (!url) throw new Error()
      const session = await bridge.sessions.thread({ type: row.kind, id: row.id })
      const answer = session.thread?.items.findLast(item => item.kind === 'assistant' || item.kind === 'user')
      if (seq !== request.current) return
      if (session.working || session.answerComplete === false || answer?.kind !== 'assistant' || !answer.text.trim()) throw new Error()
      const reply = { url, text: answer.text }
      if (destination === 'day') setDay(reply)
      else setInbox(reply)
    } catch {
      if (seq === request.current) setError('No completed reply is available. Open the session to check its progress.')
    }
  }, [bridge])
  const api = bridge.links
  return <DayWorkspace bridge={bridge}
    linkedItems={item => <MeetingLinks key={item.id} data={directory} meeting={item} />}
    onCreateTask={api && (async (id, input) => {
      onTaskError()
      const task = await bridge.todos.create(input)
      try {
        const [from, to] = await Promise.all([api.address('meeting', id), api.address('task', task.id)])
        await linkCreatedWork(api, from, to, task.text)
      } catch {
        // QuickAdd must clear a saved task even if its link failed.
        onTaskError('Task saved in Tasks, but its Plan link could not be saved.')
      }
    })}
    now={now} meetingId={meetingId} onMeeting={onMeeting} onMeetings={onMeetings}
    onFollowUp={(text, origin) => origin ? onDraft(text, undefined, { followUp: origin }) : onDraft(text)}
    sourceText={day?.text} onSourceConsumed={() => setDay(undefined)}>
    {followUp && <label ref={linkChoice} className={styles.attach}>
      <input type="checkbox" checked={attach} onChange={event => setAttach(event.target.checked)} />
      Link this follow-up session to {followUp.title}
    </label>}
    {followUp === null && <p className={styles.notice} role="status">The follow-up meeting is unavailable.</p>}
    {error && <p ref={notice} className={styles.notice} role="alert">{error}</p>}
    <Workflows links={bridge.links} sessions={directory.orbit.projection} meetings={directory.meetings} meeting={meeting} onDraft={onDraft}
      sourceText={inbox?.text} sourceUrl={inbox?.url} onSourceConsumed={() => setInbox(undefined)} />
    <Attention {...attention} onUseReply={selectReply} />
  </DayWorkspace>
}
