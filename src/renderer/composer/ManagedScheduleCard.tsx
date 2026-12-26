import * as Dialog from '@radix-ui/react-dialog'
import { Button, DropdownSelect, HoverTooltip, Text } from '@orbit/design-system'
import { CalendarClock, TriangleAlert, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { errorMessage } from '../../shared/errors'
import type { ManagedAction, ManagedBridge, ManagedConversation, ManagedDraft, ManagedRequest } from '../../shared/managedRuns'
import { ARCHIVE_AGENT_EFFECT, MANAGED_AGENTS_LABEL } from '../../shared/portableAgents'
import type { OrbitBridge } from '../../shared/types'
import { scheduleLabel } from '../agents/ManagedScheduleFields'
import { useManagedState } from '../agents/useManagedState'
import { ApprovalHeading } from '../thread/ApprovalControls'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { useAction } from '../state/useAction'
import { latestRead } from '../state/useBridgeRead'
import { visibleReads } from '../state/visibleReads'
import { ManagedScheduleEditor } from './ManagedScheduleEditor'
import { ManagedInstructions, ManagedScheduleReview, scheduleZone } from './ManagedScheduleReview'
import styles from './ManagedScheduleCard.module.css'

const REQUESTS: Record<ManagedAction, { action: string; effect: string }> = {
  revise: { action: 'Revise instructions', effect: 'Save the new instructions as the next revision.' },
  rename: { action: 'Rename agent', effect: 'Save the new name as the next revision.' },
  archive: { action: 'Archive agent', effect: ARCHIVE_AGENT_EFFECT },
  detach: { action: 'Detach session', effect: 'Pause scheduling and leave the conversation running. The next check will start a fresh session.' },
  configure: { action: 'Approve configuration', effect: 'Save these settings and approve this revision. The schedule will be paused.' },
  approve: { action: 'Approve revision', effect: 'Approve these instructions. The schedule will be paused.' },
  enable: { action: 'Enable schedule', effect: 'Orbit will run this revision while the app is open, catching up only the latest missed time today.' },
  pause: { action: 'Pause schedule', effect: 'Pause future scheduled runs. You can still run this agent manually.' },
  run_now: { action: 'Run now', effect: 'Start a run using the approved instructions and settings below.' },
}

function reviewCopy(request: ManagedRequest) {
  if (request.folderRepair) return {
    action: request.enable ? 'Approve folder and resume' : 'Approve folder',
    effect: 'Orbit could not verify the original folder. Confirm you trust the project below. ' +
      (request.enable ? 'The schedule resumes with the next run.' : 'Scheduled runs will stay off.'),
  }
  if (request.replace) return {
    action: 'Replace schedule',
    effect: request.action === 'configure'
      ? 'Approve the first agent’s instructions and settings, enable its schedule and pause the second schedule.'
      : 'Enable the first schedule and pause the second in one step.',
  }
  if (request.action === 'configure' && request.enable)
    return { action: 'Approve and enable', effect: 'Approve these instructions and settings and enable scheduled runs.' }
  const copy = REQUESTS[request.action]
  if (!request.proposed) return copy
  return { ...copy, effect: copy.effect + (request.enable ? ' The schedule will stay active.' : ' Scheduled runs will stay off.') }
}

function RequestReview({ request }: { request: ManagedRequest }) {
  const { draft, proposed, config, timeZone, replace } = request
  const next = proposed ?? draft
  return (
    <>
      {request.moveFrom && (
        <Text className={styles.identity} variant="body-sm">Moving from <strong>{request.moveFrom}</strong>. The next run starts a new session.</Text>
      )}
      {proposed && <Text className={styles.identity} variant="body-sm">Editing {draft.definition.name} · Revision {draft.revision}</Text>}
      {config ? <ManagedScheduleReview draft={next} config={config} timeZone={timeZone} /> : (
        <>
          <Text className={styles.identity} variant="body-emphasis-sm">{next.definition.name}</Text>
          <ManagedInstructions draft={next} />
        </>
      )}
      {replace && <>
        <Text variant="body-emphasis-sm" as="h3">Pause this schedule</Text>
        <ManagedScheduleReview draft={replace.draft} config={replace.config} timeZone={timeZone} />
      </>}
    </>
  )
}

type ScheduleBridge = {
  api: ManagedBridge
  onChange: OrbitBridge['onChange']
  openRun(id: string): void
}

export function ManagedScheduleCard({ runId, api, onChange, openRun, side, reviewSlot }: ScheduleBridge & {
  runId: string
  reviewSlot?: HTMLElement | null
  side?: { title: string; reportError(message: string): void; restoreFocus(): void }
}) {
  const requestOnly = !!side
  const [conversation, setConversation] = useState<ManagedConversation | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [editorId, setEditorId] = useState<string>()
  const [reviewingFrom, setReviewingFrom] = useState<{ id: string; bar: boolean }>()
  const answer = useAction()
  const row = useRef<HTMLElement>(null)
  const reviewButton = useRef<HTMLButtonElement>(null)
  const barButton = useRef<HTMLButtonElement>(null)
  const beforeRefresh = useRef<{ control: Element; bar: boolean }>()
  useEffect(() => {
    const reads = visibleReads()
    // Proposal changes leave draft membership alone. Keep a full read pending until it wins.
    let drafts: ManagedDraft[] | undefined
    let queued = false
    const { reread, dispose } = latestRead(() => {
      queued = false
      return api.conversation(runId, requestOnly || !!drafts)
    }, (result) => {
      if (queued) return
      drafts ??= result.drafts
      const next = { drafts, request: result.request }
      const control = document.activeElement
      const bar = control === barButton.current
      beforeRefresh.current = control && (bar || row.current?.contains(control)) ? { control, bar } : undefined
      setConversation(next)
      setEditorId((id) => id && next.drafts.some((draft) => draft.id === id) ? id : undefined)
      setReadError(null)
    }, (err) => setReadError(errorMessage(err)))
    const off = onChange((event) => {
      if (!requestOnly && event.kind === 'portable') drafts = undefined
      else if (event.kind !== 'managed-request' || event.runId !== runId) return
      queued = true
      reads.request(reread)
    })
    reads.request(reread)
    return () => {
      reads.dispose()
      dispose()
      off()
    }
  }, [api, onChange, runId, requestOnly])

  // A parent reviews only the pending proposal, never the side session’s other schedules.
  const drafts = requestOnly ? [] : conversation?.drafts ?? []
  const editing = editorId && drafts.find((item) => item.id === editorId)
  const first = drafts[0]
  const count = drafts.length
  const request = conversation?.request
  const reviewing = !!request && request.id === reviewingFrom?.id
  const timing = useMemo(() => request?.config &&
    [scheduleLabel(request.config), scheduleZone(request.config, request.timeZone)].filter(Boolean).join(' · '), [request])
  const error = readError ?? answer.error
  const restoreFocus = (bar: boolean) => {
    if (side) return side.restoreFocus()
    if (!bar && reviewButton.current) return reviewButton.current.focus()
    if (barButton.current) return barButton.current.focus()
    // The shortcut disappears with its request. Continue at the next available action.
    reviewSlot?.parentElement?.querySelector<HTMLButtonElement>('button:not(:disabled, [aria-hidden="true"])')?.focus()
  }
  useLayoutEffect(() => {
    const prior = beforeRefresh.current
    beforeRefresh.current = undefined
    if (prior && !prior.control.isConnected && document.activeElement === document.body) restoreFocus(prior.bar)
  }, [conversation])
  if (!count && !request && !error) return null
  const decide = (proposal: ManagedRequest, accept: boolean) => answer.run(async () => {
    try {
      await api.answer(runId, proposal.id, accept)
    } catch (err) {
      // A retryable error belongs in the dialog. Only carry it into the parent if
      // the proposal is gone (applying can fail after its card disappears).
      if (side) {
        const current = row.current && await api.conversation(runId, true).catch(() => null)
        if (current?.request?.id !== proposal.id) side.reportError(`${proposal.draft.definition.name} · ${errorMessage(err)}`)
      }
      throw err
    }
  })
  return (
    <>
      {/* The fixed bar opens the same request as the composer, even far up a long transcript. */}
      {request && reviewSlot && createPortal(
        <Button ref={barButton} hierarchy="ghost" size="xs" className={styles.review} aria-haspopup="dialog"
          startIcon={<TriangleAlert />} onClick={() => setReviewingFrom({ id: request.id, bar: true })}>Review agent request</Button>,
        reviewSlot,
      )}
      {!request && reviewSlot && first && createPortal(
        <HoverTooltip content="Manage agents" focusable={false}>
          <Button ref={barButton} hierarchy="ghost" size="xs" className={styles.agents} aria-haspopup="dialog"
            startIcon={<CalendarClock />} onClick={() => setEditorId(first.id)}>
            {count} {count === 1 ? 'agent' : 'agents'}
          </Button>
        </HoverTooltip>,
        reviewSlot,
      )}
      {request && (
        <section className={styles.request} aria-label={MANAGED_AGENTS_LABEL} ref={row}>
          <div className={styles.decision}>
            <ApprovalHeading title={<>{reviewCopy(request).action} · <span>{request.draft.definition.name}</span></>}>
              {timing && <Text variant="body-sm" tone="secondary">{timing}</Text>}
              {side && <Text variant="body-sm" tone="secondary" className={styles.source}>Side session · {side.title}</Text>}
            </ApprovalHeading>
            <Button ref={reviewButton} hierarchy="primary" aria-haspopup="dialog" onClick={() => setReviewingFrom({ id: request.id, bar: false })}>Review request</Button>
          </div>
        </section>
      )}
      {/* Keep an open editor and its unsaved fields if a proposal arrives mid-edit. */}
      {editing && (
        <ScheduleSettings runId={runId} draft={editing} drafts={drafts} api={api} onChange={onChange}
          openRun={openRun} editAgent={setEditorId} fallbackFocus={() => restoreFocus(true)} />
      )}
      {reviewing && (
        <ScheduleDialog wide={!!request.config} title={reviewCopy(request).action} description={reviewCopy(request).effect} busy={answer.busy}
          close={() => setReviewingFrom(undefined)} fallbackFocus={() => restoreFocus(reviewingFrom.bar)}>
          <div className={styles.reviewBody}>
            <RequestReview request={request} />
          </div>
          <div className={styles.footer}>
            {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
            <Button hierarchy="ghost" disabled={answer.busy}
              onClick={() => void decide(request, false)}>Dismiss request</Button>
            <Button hierarchy="primary" disabled={answer.busy || !!readError}
              onClick={() => void decide(request, true)}>{reviewCopy(request).action}</Button>
          </div>
        </ScheduleDialog>
      )}
      {error && !reviewing && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
    </>
  )
}

function ScheduleSettings({ runId, draft, drafts, api, onChange, openRun, editAgent, fallbackFocus }: ScheduleBridge & {
  runId: string
  draft: ManagedDraft
  drafts: ManagedDraft[]
  editAgent(id?: string): void
  fallbackFocus(): void
}) {
  const { state, readError } = useManagedState(api, draft, onChange, runId)
  const settings = useAction()
  const description = drafts.length > 1 ? `${drafts.length} agents` : draft.definition.name
  return (
    <ScheduleDialog wide title="Schedule settings" description={description} busy={settings.busy} close={() => editAgent()} fallbackFocus={fallbackFocus}>
      {drafts.length > 1 && (
        <DropdownSelect name="Managed agent" options={drafts.map(({ id, definition }) => ({ value: id, label: definition.name }))}
          hierarchy="secondary" value={draft.id} disabled={settings.busy} onValueChange={editAgent} />
      )}
      {state ? (
        <ManagedScheduleEditor key={draft.id + ':' + draft.revision} api={api} draft={draft} state={state} readError={readError}
          action={settings} close={() => editAgent()} openRun={openRun} />
      ) : readError ? (
        <Text role="alert" variant="body-sm" tone="system-destructive">{readError}</Text>
      ) : <Text variant="body-sm" tone="secondary">Loading settings…</Text>}
    </ScheduleDialog>
  )
}

function ScheduleDialog({ wide, title, description, close, busy, fallbackFocus, children }: {
  wide: boolean
  title: string
  description: string
  close(): void
  busy: boolean
  fallbackFocus?(): void
  children: ReactNode
}) {
  const opener = useRef(document.activeElement)
  const heading = useRef<HTMLHeadingElement>(null)
  return (
    <Dialog.Root open onOpenChange={(open) => !open && !busy && close()}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${styles.dialog}`}
          data-wide={wide || undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            heading.current?.focus()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (opener.current instanceof HTMLElement && opener.current !== document.body && opener.current.isConnected) opener.current.focus()
            else fallbackFocus?.()
          }}
          onEscapeKeyDown={(event) => {
            if (busy || event.target instanceof HTMLElement && event.target.closest('[role="listbox"]')) event.preventDefault()
          }}
          onInteractOutside={(event) => event.preventDefault()}>
          <header className={styles.dialogHeader}>
            <Dialog.Title asChild>
              <Text variant="heading-h3" as="h2" ref={heading} tabIndex={-1}>{title}</Text>
            </Dialog.Title>
            <Dialog.Description asChild>
              <Text variant="body-sm" tone="secondary">{description}</Text>
            </Dialog.Description>
            <Dialog.Close asChild>
              <Button className={styles.close} hierarchy="ghost" iconOnly startIcon={<X />} aria-label="Close dialog" disabled={busy} />
            </Dialog.Close>
          </header>
          <div className={styles.dialogBody}>{children}</div>
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}
