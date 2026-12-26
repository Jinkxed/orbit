import { useLayoutEffect, useRef } from 'react'
import type { OrbitBridge } from '../../shared/types'
import { linkCreatedWork } from '../links/changeLink'
import { MeetingLinks } from '../links/MeetingLinks'
import type { Directory, Meeting } from '../links/directory'
import { Attention, type AttentionProps } from './Attention'
import { DayWorkspace, type DayWorkspaceProps } from './DayWorkspace'
import type { PlanDraftHandler } from './WorkflowState'
import { Workflows } from './Workflows'
import styles from './Plan.module.css'

type Props = AttentionProps & {
  directory: Directory
  bridge: OrbitBridge
  meetingId?: string
  onComposerMeeting: DayWorkspaceProps['onComposerMeeting']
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

export function Plan({ directory, bridge, now, meetingId, meeting, onMeeting, onComposerMeeting, onMeetings, attach, followUp, setAttach, onTaskError, onDraft, ...attention }: Props) {
  const linkChoice = useRef<HTMLLabelElement>(null)
  const followUpId = followUp?.id
  useLayoutEffect(() => {
    if (followUpId) linkChoice.current?.scrollIntoView?.({ block: 'nearest' })
  }, [followUpId])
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
    now={now} meetingId={meetingId} onMeeting={onMeeting} onComposerMeeting={onComposerMeeting} onMeetings={onMeetings}
    onFollowUp={(text, origin) => origin ? onDraft(text, undefined, { followUp: origin }) : onDraft(text)}>
    {followUp && <label ref={linkChoice} className={styles.attach}>
      <input type="checkbox" checked={attach} onChange={event => setAttach(event.target.checked)} />
      Link this follow-up session to {followUp.title}
    </label>}
    {followUp === null && <p className={styles.notice} role="status">The follow-up meeting is unavailable.</p>}
    <Workflows links={bridge.links} sessions={directory.orbit.projection} meetings={directory.meetings} meeting={meeting} onDraft={onDraft} />
    <Attention {...attention} now={now} />
  </DayWorkspace>
}
