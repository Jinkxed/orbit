import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@orbit/design-system'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { SavedFocusDrafts } from './WorkflowFocus'
import { WorkflowInbox, type ReplySessions } from './WorkflowInbox'
import { hasReplyDrafts, type WorkflowDraftHandler, type WorkflowMeeting } from './WorkflowState'
import type { LinkAPI } from '../links/directory'
import styles from './Workflows.module.css'

interface WorkflowsProps {
  links?: LinkAPI
  onDraft: WorkflowDraftHandler
  meeting: WorkflowMeeting | null
  meetings: WorkflowMeeting[]
  sessions: ReplySessions
  sourceText?: string
  sourceUrl?: string
  onSourceConsumed?: () => void
}

/** Keep local drafts accessible without showing setup controls on an empty day. */
export function Workflows({ meetings, meeting, ...props }: WorkflowsProps) {
  const [saved, setSaved] = useState(hasReplyDrafts)
  const [open, setOpen] = useState(false)
  const [keepDrafts, setKeepDrafts] = useState(false)
  const inbox = useRef<HTMLElement>(null)
  const visible = useDocumentVisible()
  const covered = useCovered()
  const { sourceText, onSourceConsumed } = props
  const incoming = visible && !covered && !!sourceText
  useLayoutEffect(() => {
    if (incoming) {
      setOpen(true)
      inbox.current?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [incoming, sourceText])
  const accessible = useMemo(() => {
    const byId = new Map<string, WorkflowMeeting>()
    for (const item of meetings) {
      byId.set(item.id, item)
      for (const id of item.aliases ?? []) byId.set(id, item)
    }
    return byId
  }, [meetings])
  return <>
    <SavedFocusDrafts accessible={accessible} onDraft={props.onDraft} />
    {!open && !incoming && saved && <Button size="xs" onClick={() => setOpen(true)}>Review saved replies</Button>}
    {(open || incoming || keepDrafts) && <section className={styles.content} aria-label="Inbox replies" hidden={!open && !incoming} ref={inbox}>
      <WorkflowInbox {...props} suspended={!visible || covered || (!open && !incoming)}
        meeting={(meeting && accessible.get(meeting.id)) ?? null} accessible={accessible}
        close={(hasDrafts, storageError) => {
          if (sourceText) onSourceConsumed?.()
          setSaved(hasDrafts)
          setKeepDrafts(storageError)
          setOpen(false)
        }} />
    </section>}
  </>
}
