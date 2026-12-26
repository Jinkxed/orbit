import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import { useCovered } from '../state/covered'
import { MeetingLinks } from '../links/MeetingLinks'
import { type Directory, type Meeting, rowUrl } from '../links/directory'
import { Attention, type AttentionProps } from './Attention'
import { DayWorkspace } from './DayWorkspace'
import type { WorkflowDraftHandler } from './WorkflowState'
import { Workflows } from './Workflows'
import styles from './Plan.module.css'

type Reply = { text: string; url: string }
type Props = Omit<AttentionProps, 'onUseReply'> & {
  directory: Directory
  bridge: OrbitBridge
  now: number
  meetingId?: string
  onMeeting(item: Meeting | null): void
  onMeetings(items: Meeting[]): void
  meeting: Meeting | null
  attach: boolean
  setAttach(value: boolean): void
  result?: { id: string; destination: 'day' | 'workflows' }
  clearResult(): void
  onDraft: WorkflowDraftHandler
}

export function Plan({ directory, result, clearResult, bridge, now, meetingId, meeting, onMeeting, onMeetings, attach, setAttach, onDraft, ...attention }: Props) {
  const [day, setDay] = useState<Reply>()
  const [inbox, setInbox] = useState<Reply>()
  const [error, setError] = useState('')
  const notice = useRef<HTMLParagraphElement>(null)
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
  // Only an unchanged Plan request opts a new run into a preview. Never import or send it here.
  const replyRow = result && directory.orbit.projection.sourceRun(result.id)
  const covered = useCovered()
  const visible = !covered && directory.orbit.projection.visible
  const received = useRef<string>()
  useEffect(() => {
    if (!visible || !result || !replyRow || document.hidden || received.current === result.id) return
    if (replyRow.lastTurn === 'failed' || replyRow.lastTurn === 'interrupted') {
      clearResult()
      setError('The Plan request stopped. Open the session to review the result.')
    } else if (replyRow.lastTurn === 'completed' && rowUrl(replyRow)) {
      received.current = result.id
      void selectReply(replyRow, result.destination)
    }
  }, [result, replyRow, visible, selectReply, clearResult])
  const active = meeting && directory.meetings.find(item => item.id === meeting.id)
  const linkedItems = active && <MeetingLinks key={active.id} data={directory} meeting={active} />
  return <DayWorkspace bridge={bridge} linkedItems={linkedItems} now={now} meetingId={meetingId} onMeeting={onMeeting} onMeetings={onMeetings}
    onFollowUp={text => onDraft(text)} onDraft={text => onDraft(text, undefined, 'day')} sourceText={day?.text} onSourceConsumed={() => {
      setDay(undefined)
      if (result?.destination === 'day') clearResult()
    }}>
    {meeting && <label className={styles.attach}>
      <input type="checkbox" checked={attach} onChange={event => setAttach(event.target.checked)} />
      Link the next new session to {meeting.title}
    </label>}
    {error && <p ref={notice} className={styles.notice} role="alert">{error}</p>}
    <Workflows meetings={directory.meetings} meeting={meeting} onDraft={onDraft} sourceText={inbox?.text} sourceUrl={inbox?.url} onSourceConsumed={() => {
      setInbox(undefined)
      if (result?.destination === 'workflows') clearResult()
    }} />
    <Attention {...attention} onUseReply={selectReply} />
  </DayWorkspace>
}
