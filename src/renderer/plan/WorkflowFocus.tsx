import { Button } from '@orbit/design-system'
import { isRecord } from '../../shared/guards'
import { workflowSession } from '../../shared/planWorkflows'
import { restoreMeetingId, useWorkflowStorage, type WorkflowDraftHandler, type WorkflowMeeting } from './WorkflowState'
import styles from './Workflows.module.css'

const actions = {
  focus: ['follow-up', 'Take on this follow-up and report the result. Ask before any external action.'],
  wrap: ['wrap-up', 'Review unfinished work, open promises and pending replies. Keep the review private and read-only.'],
  resume: ['open item', 'Resume this open item and confirm the next step. Ask before any external action.'],
  shift: ['shift handoff', 'Draft a private shift handoff including pending decisions and next steps. Do not start a shift.'],
}

type FocusMode = keyof typeof actions
type FocusDraft = { scope: string; session: string; meetingId: string | null }
type FocusState = { mode: FocusMode; drafts: Partial<Record<FocusMode, FocusDraft>> }
const emptyFocus: FocusState = { mode: 'focus', drafts: {} }

function isFocusDraft(value: unknown): value is FocusDraft {
  if (!value || typeof value !== 'object') return false
  const draft = value as Partial<FocusDraft>
  return typeof draft.scope === 'string' && typeof draft.session === 'string' &&
    (draft.meetingId === null || typeof draft.meetingId === 'string')
}

function isFocusState(value: unknown): value is FocusState {
  if (!value || typeof value !== 'object') return false
  const state = value as Partial<FocusState>
  return typeof state.mode === 'string' && Object.hasOwn(actions, state.mode) &&
    !!state.drafts && Object.values(state.drafts).every(isFocusDraft)
}

function restoreFocus(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.drafts)) return value
  const drafts = Object.fromEntries(Object.entries(value.drafts).map(([mode, draft]) => [mode, restoreMeetingId(draft)]))
  return { ...value, drafts }
}

/** Recovery only. New requests use the Plan composer directly. */
export function SavedFocusDrafts({ accessible, onDraft }: {
  accessible: ReadonlyMap<string, WorkflowMeeting>
  onDraft: WorkflowDraftHandler
}) {
  const { value, save, storageError } = useWorkflowStorage('focus', emptyFocus, isFocusState, restoreFocus)
  return <>{(Object.keys(actions) as FocusMode[]).map(mode => {
    const draft = value.drafts[mode]
    if (!draft?.scope.trim()) return null
    const title = draft.meetingId && accessible.get(draft.meetingId)?.title
    const session = workflowSession(draft.session)
    const text = [
      actions[mode][1], draft.scope.trim(), title && 'Meeting title (context only)\n' + JSON.stringify(title),
    ].filter(Boolean).join('\n\n')
    return <div key={mode} className={styles.actions}>
      <Button size="xs" onClick={() => onDraft(text, session ?? undefined)}>Open saved {actions[mode][0]}</Button>
      {session && <Button hierarchy="ghost" size="xs" onClick={() => onDraft(text)}>Open in Plan composer</Button>}
      <Button hierarchy="ghost" size="xs" onClick={() => {
        const drafts = { ...value.drafts }
        delete drafts[mode]
        save({ ...value, drafts })
      }}>Dismiss</Button>
    </div>
  })}
    {storageError && <p role="alert">Could not dismiss the saved draft permanently.</p>}
  </>
}
