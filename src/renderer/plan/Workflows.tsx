import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { VisuallyHidden } from '@orbit/design-system'
import { ChevronDown, Inbox, Timer, SlidersHorizontal } from 'lucide-react'
import { WorkflowFocus } from './WorkflowFocus'
import { WorkflowInbox } from './WorkflowInbox'
import { useWorkflowStorage, type WorkflowDraftHandler, type WorkflowMeeting } from './WorkflowState'
import { isProfileList, WorkflowTemplates } from './WorkflowTemplates'
import styles from './Workflows.module.css'

export interface WorkflowsProps {
  /** Stage text and return false if declined. Call onDiscard only if cleared before submission. */
  onDraft: WorkflowDraftHandler
  meeting: WorkflowMeeting | null
  meetings?: WorkflowMeeting[]
  sourceText?: string
  /** The picker supplies this for correlated results. A body alone cannot verify a send. */
  sourceUrl?: string
  onSourceConsumed: () => void
}

const panels = [
  { id: 'inbox', label: 'Inbox', Icon: Inbox },
  { id: 'focus', label: 'Focus & wrap-up', Icon: Timer },
  { id: 'templates', label: 'Templates', Icon: SlidersHorizontal },
] as const
type Panel = (typeof panels)[number]['id']

/**
 * Drafts and imported excerpts stay in the renderer's local store. The picker associates results with
 * an existing session, and the composer controls delivery. The provider must enforce native approval,
 * a version condition, and idempotency for external delivery.
 */
export function Workflows({ onDraft, meeting, meetings, sourceText, sourceUrl, onSourceConsumed }: WorkflowsProps) {
  const id = useId()
  const inbox = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (sourceText) inbox.current?.scrollIntoView?.({ block: 'nearest' })
  }, [sourceText])
  const [panel, setPanel] = useState<Panel | null>(null)
  const [opened, setOpened] = useState<Panel[]>([])
  const { value: profiles, save, storageError } = useWorkflowStorage('templates', [], isProfileList)
  const accessible = useMemo(() => {
    const byId = new Map<string, WorkflowMeeting>()
    for (const item of meetings ?? []) {
      byId.set(item.id, item)
      for (const id of item.aliases ?? []) byId.set(id, item)
    }
    return byId
  }, [meetings])
  const selectedMeeting = (meeting && accessible.get(meeting.id)) ?? null
  const content = {
    inbox: () => <WorkflowInbox meeting={selectedMeeting} {...{ onDraft, accessible, sourceText, sourceUrl, onSourceConsumed, profiles }} />,
    focus: () => <WorkflowFocus meeting={selectedMeeting} {...{ onDraft, accessible }} />,
    templates: () => <>
      <WorkflowTemplates {...{ profiles, save, onDraft }} />
      {storageError && <p role="alert" className={styles.warning}>Local storage is unavailable. Template edits are kept until you leave the view.</p>}
    </>,
  }

  return (
    <section aria-labelledby={id + '-title'} className={styles.workflows}>
      <VisuallyHidden role="heading" aria-level={2} id={id + '-title'}>Workflows</VisuallyHidden>
      <div className={styles.controls}>
        {panels.map(({ id: name, label, Icon }) => (
          <button type="button" key={name} ref={name === 'inbox' ? inbox : undefined} id={id + '-' + name + '-button'} className={styles.toggle}
            aria-expanded={panel === name} aria-controls={id + '-' + name}
            onClick={() => {
              setPanel(panel === name ? null : name)
              if (!opened.includes(name)) setOpened([...opened, name])
            }}>
            <Icon size={14} aria-hidden="true" />
            {label}
            {name === 'inbox' && sourceText?.trim() && <span className={styles.pending}>Result ready</span>}
            <ChevronDown className={styles.chevron} size={12} aria-hidden="true" />
          </button>
        ))}
      </div>
      {panels.map(({ id: name }) => (
        <div key={name} id={id + '-' + name} role="region" aria-labelledby={id + '-' + name + '-button'}
          className={styles.content} hidden={panel !== name}>
          {opened.includes(name) && content[name]()}
        </div>
      ))}
    </section>
  )
}
