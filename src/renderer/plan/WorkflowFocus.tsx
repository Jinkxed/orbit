import { useContext } from 'react'
import { Button } from '@orbit/design-system'
import { isRecord } from '../../shared/guards'
import { workflowSession } from '../../shared/planWorkflows'
import { OpenLink } from '../openExternal'
import { restoreMeetingId, useWorkflowStorage, type WorkflowDraftHandler, type WorkflowMeeting } from './WorkflowState'
import styles from './Workflows.module.css'

const actions = {
  focus: {
    label: 'Delegate a follow-up',
    field: 'Next step and evidence',
    placeholder: 'Choose a commitment or request and describe the result you need.',
    prompt: 'Take on the explicit next step below in the selected existing session. Use only the supplied context and permissions already available in this session. Acknowledge the specific task, flag any ambiguity, and report the result and evidence. Ask for separate approval before any external action.',
  },
  wrap: {
    label: 'Review unfinished work',
    field: 'Day and approved sources',
    placeholder: 'Add the day, commitments, or session links you want reviewed.',
    prompt: 'Review the selected day using the approved sources named below. List unfinished promises with owner and documented due date, idle or blocked work, and final replies awaiting review. Keep explicit completion distinct and link each open item to evidence. Name the first action to pick up. Surface missing access and return a private read-only review.',
  },
  resume: {
    label: 'Resume an open item',
    field: 'Item and next step',
    placeholder: 'Name the unfinished item and what to do next.',
    prompt: 'Resume this one open item in the selected existing session. Acknowledge the next step and use the existing session context and permissions. Ask for separate approval before any external action.',
  },
  shift: {
    label: 'Prepare a shift handoff',
    field: 'Items for the next shift',
    placeholder: 'Add owners, pending decisions, source links and the first next step.',
    prompt: 'Prepare a private shift handoff from the named items and approved sources below. Include current state, pending decisions, known owners, source links and the first next step. Distinguish finished, idle and blocked work. Return a draft here for review. Do not start a shift or change external records.',
  },
}

type FocusMode = keyof typeof actions
type FocusDraft = { scope: string; session: string; meetingId: string | null }
type FocusState = { mode: FocusMode; drafts: Partial<Record<FocusMode, FocusDraft>> }
const emptyFocus: FocusState = { mode: 'focus', drafts: {} }
const emptyDraft: FocusDraft = { scope: '', session: '', meetingId: null }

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

export function WorkflowFocus({ meeting, accessible, onDraft }: {
  meeting: WorkflowMeeting | null
  accessible: ReadonlyMap<string, WorkflowMeeting>
  onDraft: WorkflowDraftHandler
}) {
  const { value: state, save, storageError } = useWorkflowStorage('focus', emptyFocus, isFocusState, restoreFocus)
  const openLink = useContext(OpenLink)
  const value = state.drafts[state.mode] ?? emptyDraft
  const action = actions[state.mode]
  const linkedMeeting = value.meetingId ? accessible.get(value.meetingId) : undefined
  const context = value.meetingId ? linkedMeeting : meeting
  const update = (draft: FocusDraft) => save({ ...state, drafts: { ...state.drafts, [state.mode]: draft } })
  const session = workflowSession(value.session)
  return (
    <div className={styles.stack}>
      <label className={styles.field}>Action
        <select value={state.mode} onChange={event => save({ ...state, mode: event.target.value as FocusMode })}>
          {Object.entries(actions).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
        </select>
      </label>
      <div className={styles.fieldRow}>
        <label className={styles.field}>Intended existing session
          <input value={value.session} maxLength={220} placeholder="orbit://session/…" onChange={event => update({ ...value, session: event.target.value })} />
        </label>
        {session && <Button size="xs" onClick={() => openLink(session, null)}>Open session</Button>}
      </div>
      {value.session && !session && <p className={styles.warning}>Use a valid Orbit session link.</p>}
      <label className={styles.field}>{action.field}
        <textarea value={value.scope} rows={3} maxLength={12_000} placeholder={action.placeholder} onChange={event => update({ ...value, scope: event.target.value })} />
      </label>
      {(value.meetingId || meeting) && <label className={styles.check}>
        <input type="checkbox" checked={!!value.meetingId} onChange={event => update({
          ...value, meetingId: event.target.checked ? meeting?.id ?? null : null,
        })} />
        {context ? 'Include meeting context for ' + context.title : 'Meeting context unavailable'}
      </label>}
      <div className={styles.actions}>
        <Button size="xs" hierarchy="primary" disabled={!session || !value.scope.trim()} onClick={() => {
          if (!session) return
          onDraft([
            action.prompt,
            'Use this existing Orbit session: ' + session,
            linkedMeeting && 'Meeting title (context only)\n' + JSON.stringify(linkedMeeting.title),
            value.scope.trim(),
          ].filter(Boolean).join('\n\n'), session)
        }}>Draft in composer</Button>
        <span className={styles.muted}>Continue in the intended session. Use session controls to mark work done.</span>
      </div>
      {storageError && <p role="alert" className={styles.warning}>Local storage is unavailable. This draft is kept until you leave the view.</p>}
    </div>
  )
}
