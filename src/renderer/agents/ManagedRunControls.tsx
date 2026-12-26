import { memo, useEffect, useId, useImperativeHandle, useMemo, useState, type Ref } from 'react'
import { Button, DropdownSelect, Input, Text } from '@orbit/design-system'
import { ArrowUpRight, CalendarDays, CircleCheck, CircleDashed, ClipboardList, FolderOpen, Pencil, Play, SlidersHorizontal, ToggleLeft, ToggleRight } from 'lucide-react'
import { capabilityById, resolveCapability, type CapabilityId } from '../../shared/capabilities'
import { hasManagedSchedule, managedModelError, type ManagedBridge } from '../../shared/managedRuns'
import type { Revision } from '../../shared/portableAgents'
import { PROVIDER_NAME } from '../../shared/providerNames'
import type { CliProvider, OrbitBridge } from '../../shared/types'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { useAction } from '../state/useAction'
import { effortLabel } from '../../shared/models'
import { folderName } from '../../shared/folders'
import type { Summary } from './weekly'
import type { useInvestigation } from './FailureDetails'
import styles from './ManagedAgents.module.css'
import { InspectorHistory } from './ManagedRunHistory'
import { MANAGED_DEFAULT_EFFORT, scheduleLabel, SlackFields, ManagedCron, scheduleEdit, timingForm, ManagedDays, managedDate, ManagedEffort, ManagedRepeat, ScheduleApproval, type ScheduleReview } from './ManagedScheduleFields'
import { useManagedState } from './useManagedState'

const modelKey = (provider: string, id: string) => provider + '/' + id
export function ManagedRunControls({
  api, id, revision, instructions, changed, onChange, openRun, refreshRef, onDirty, hidden, snapshot, investigation,
}: Revision & {
  hidden?: boolean
  snapshot?: Summary['snapshot']
  investigation?: ReturnType<typeof useInvestigation>
  api: ManagedBridge
  instructions: string
  changed: boolean
  onChange: OrbitBridge['onChange']
  openRun?: (id: string) => void
  refreshRef?: Ref<() => Promise<void>>
  onDirty?: (dirty: boolean) => void
}) {
  const { state, readError, refresh } = useManagedState(api, { id, revision }, onChange, undefined, hidden)
  useImperativeHandle(refreshRef, () => refresh, [refresh])
  const [form, setForm] = useState<{ token: string | null; folder: string; model: string; effort: string | null } & ReturnType<typeof timingForm>>()
  const [page, setPage] = useState<'workspace' | 'schedule' | { reset: string }>()
  const [review, setReview] = useState<ScheduleReview & { token: string | null; revision: number }>()
  const settings = useAction()
  const launch = useAction()
  const autoDoneHint = useId()
  const ref = { id, revision }
  const saved = state?.binding
  const { setAutoDone } = api
  const autoDone = saved?.autoDone ?? false
  const token = saved?.token ?? null
  const savedModel = saved ? modelKey(saved.provider, saved.model) : ''
  const folder = form?.folder ?? saved?.folder ?? ''
  const model = form?.model ?? savedModel
  const savedEffort = saved?.effort ?? null
  const effort = form ? form.effort : savedEffort
  const fields = form ?? timingForm(saved)
  const { time, cadence, days, cron, slackCheck } = fields
  const schedule = scheduleEdit(fields, saved, revision)
  const options = state?.models.map((m) => ({ value: modelKey(m.provider, m.id), label: PROVIDER_NAME[m.provider] + ' · ' + m.label })) ?? []
  const selected = state?.models.find((m) => modelKey(m.provider, m.id) === model)
  options.unshift({ value: '', label: 'Choose a model' })
  if (model && !selected && saved && model === savedModel) options.push({ value: model, label: PROVIDER_NAME[saved.provider] + ' · ' + saved.model + ' (unavailable)' })
  const newSession = folder !== (saved?.folder ?? '') || model !== savedModel || effort !== savedEffort
  const dirty = newSession || schedule.dirty
  useEffect(() => onDirty?.(dirty), [dirty, onDirty])
  const stale = !saved?.approved
  const formStale = !!form && form.token !== token
  const edit = (patch: Partial<Omit<NonNullable<typeof form>, 'token'>>) =>
    setForm({ token: form ? form.token : token, folder, model, effort, ...fields, ...patch })
  const modelError = model ? managedModelError(selected, effort) : null
  const error = readError ?? settings.error ?? modelError ?? launch.error ?? state?.error
  const canReset = !dirty && !changed && !stale && !formStale && !readError
  const ready = canReset && !modelError
  const scheduleState = schedule.invalid ? 'invalid' : !hasManagedSchedule(schedule.timing) ? 'missing'
    : ready && saved.enabled ? 'enabled' : 'off'
  const setup = !saved
  const view = typeof page === 'object' ? page.reset === token ? 'reset' : 'overview'
    : page ?? (setup || dirty ? 'workspace' : 'overview')
  const reviewing = review && review.revision === revision && review.token === token
  const enable = hasManagedSchedule(schedule.timing) && (fields.enableOverride ?? review?.enable ?? false)
  const blocked = newSession && (state?.busy || launch.busy)
  const status = state?.busy || state?.needsYou ? state.status || 'Working'
    : changed ? 'Unsaved draft'
    : stale ? 'Awaiting approval'
    : dirty ? 'Unsaved settings'
    : 'Approved · Revision ' + revision
  const statusTone = state?.needsYou ? 'attention' : state?.busy ? 'working'
    : changed || stale || dirty ? 'attention' : 'approved'
  const invalid = changed || !selected || !!modelError || !folder || schedule.invalid || settings.busy || formStale || !!readError
  const cancel = () => {
    setPage(undefined)
    setReview(undefined)
    setForm(undefined)
  }
  const beginReview = () => void settings.run(async () => {
    setReview({ ...await schedule.review(api, folder), token, revision })
  })
  const modelName = (key: string) => options.find(option => option.value === key)?.label ?? key
  const effortName = (value: string | null) => value ? effortLabel(value) : MANAGED_DEFAULT_EFFORT
  if (hidden) return null

  const previousSchedule = reviewing && saved ? scheduleLabel(saved) : null
  const nextSchedule = reviewing ? scheduleLabel(schedule.timing) : null
  const toggle = saved && hasManagedSchedule(saved) && (saved.enabled || ready) && (
    <Button hierarchy="ghost" role="switch" aria-label={saved.enabled ? 'Pause schedule' : 'Enable schedule'}
      aria-checked={saved.enabled} endIcon={saved.enabled ? <ToggleRight /> : <ToggleLeft />}
      disabled={settings.busy} onClick={() => void settings.run(() => api.schedule(ref, saved.token, !saved.enabled))}>
      {saved.enabled ? 'On' : 'Schedule paused'}
    </Button>
  )
  const session = state?.runId && openRun && (
    <Button hierarchy={state.busy || state.needsYou ? 'primary' : 'ghost'} endIcon={<ArrowUpRight />}
      onClick={() => openRun(state.runId!)}>Open session</Button>
  )
  return (
    <section aria-label="Local execution" className={styles.execution}>
      {state && <>
        <div className={styles.line}>
          <strong role="status" className={styles.status} data-tone={statusTone}>
            {statusTone === 'approved' ? <CircleCheck size={16} /> : <CircleDashed size={16} />}{status}
          </strong>
          {(state.busy || state.needsYou) && session}
          {!state.busy && view === 'overview' && !reviewing && saved && ready && state.canRun &&
            <Button hierarchy={state.needsYou ? 'secondary' : 'primary'} startIcon={<Play />} disabled={settings.busy || launch.busy}
              onClick={() => void launch.run(() => api.runNow(ref, saved.token))}>{launch.busy ? 'Starting…' : 'Run now'}</Button>}
        </div>
        {!reviewing && view === 'overview' && saved ? <>
          <div className={styles.schedule}>
            <div className={styles.line}><strong><CalendarDays size={16} />Schedule</strong>{toggle}</div>
            <Button hierarchy="link" aria-label="Edit schedule" className={styles.property} endIcon={<Pencil />} onClick={() => setPage('schedule')}>
              {scheduleLabel(saved)}
            </Button>
            {hasManagedSchedule(saved) && <span>{saved.enabled && state.nextAt !== null && <>Next run {managedDate(state.nextAt, state.timeZone)} · </>}{state.timeZone}</span>}
            {saved.slackCheck && <span>Slack check · {saved.slackCheck.channelId}</span>}
          </div>
          <div className={styles.block}>
            <div className={styles.line}>
              <strong className={styles.heading}><SlidersHorizontal size={16} />Run settings</strong>
              <Button hierarchy="ghost" className={styles.edit} aria-label="Edit run settings" startIcon={<Pencil />} onClick={() => setPage('workspace')}>Edit</Button>
            </div>
            <dl className={styles.facts}>
              <dt>Project</dt><dd title={folder}>{folderName(folder)}</dd>
              <dt>Model</dt><dd>{modelName(model)}</dd>
              {(selected?.efforts.length || effort) ? <><dt>Reasoning</dt><dd>{effortName(effort)}</dd></> : null}
              <dt>Permissions</dt><dd>Auto</dd>
            </dl>
            {setAutoDone && <>
              <Button hierarchy="ghost" role="switch" aria-checked={autoDone} aria-describedby={autoDoneHint}
                endIcon={autoDone ? <ToggleRight /> : <ToggleLeft />} disabled={settings.busy}
                onClick={() => void settings.run(() => setAutoDone(ref, saved.token, !autoDone))}>
                Automatically mark successful runs as done
              </Button>
              <Text id={autoDoneHint} variant="body-sm" tone="secondary">
                Unpinned sessions move to Previous work on Home. You can still open them in Recent runs.
              </Text>
            </>}
            {stale && <Button hierarchy="primary" disabled={invalid} onClick={beginReview}>Review changes</Button>}
            {state.runId && !state.busy && (canReset || !state.needsYou && openRun) && <details><summary>Session</summary><div className={styles.line}>
              {!state.needsYou && session}
              {canReset && <Button hierarchy="ghost" onClick={() => setPage({ reset: saved.token })}>Use a new session…</Button>}
            </div></details>}
          </div>
        </> : view === 'reset' && saved ? <div className={styles.block}>
          <strong>Start a new session?</strong>
          The schedule will pause. Your next run will start a new session.
          {saved.enabled && toggle}
          <div className={styles.line}>
            <Button hierarchy="ghost" onClick={cancel}>Back</Button>
            <Button hierarchy="primary" disabled={!canReset || settings.busy || state.busy || launch.busy}
              onClick={() => void settings.run(async () => {
                await api.resetSession(ref, saved.token)
                cancel()
              })}>New session and pause</Button>
          </div>
        </div> : <div className={styles.block}>
          <div className={styles.line}>
            <strong className={styles.step}>{setup ? reviewing ? '3 of 3 · Review' : view === 'workspace' ? '1 of 3 · Workspace' : '2 of 3 · Schedule'
              : reviewing ? 'Review changes' : view === 'workspace' ? 'Run settings' : 'Schedule'}</strong>
            {!reviewing && saved?.enabled && toggle}
          </div>
          {reviewing ? <>
            <dl className={styles.facts}>
              <dt>Project</dt><dd>{saved && saved.folder !== review.project.folder && <del>{saved.folder}</del>}{review.project.folder}</dd>
              <dt>Model</dt><dd>{saved && model !== savedModel && <del>{modelName(savedModel)}</del>}{modelName(model)}</dd>
              <dt>Reasoning</dt><dd>{saved && effort !== savedEffort && <del>{effortName(savedEffort)}</del>}{effortName(effort)}</dd>
              <dt>Schedule</dt><dd>{previousSchedule && previousSchedule !== nextSchedule && <del>{previousSchedule}</del>}
                {nextSchedule} {hasManagedSchedule(schedule.timing) && review.timeZone}</dd>
              {(saved?.slackCheck || slackCheck) && <><dt>Slack check</dt><dd>
                {saved?.slackCheck && (saved.slackCheck.match !== slackCheck?.match || saved.slackCheck.channelId !== slackCheck?.channelId) && <del>{saved.slackCheck.channelId} · {saved.slackCheck.match}</del>}
                {slackCheck ? slackCheck.channelId + ' · ' + slackCheck.match : 'Removed'}</dd></>}
              <dt>Permissions</dt><dd>Auto</dd>
            </dl>
            {hasManagedSchedule(schedule.timing) && <ScheduleApproval enabled={enable} disabled={settings.busy}
              onChange={enableOverride => edit({ enableOverride })} />}
          </> : view === 'workspace' ? <>
            <div className={styles.actions}>
              <Button hierarchy="secondary" startIcon={<FolderOpen />} disabled={settings.busy} onClick={() => void settings.run(async () => {
                const path = await api.chooseFolder()
                if (path) edit({ folder: path })
              })}>
                Choose project folder
              </Button>
              {folder && <span>{folder}</span>}
            </div>
            <div className={styles.executionField}>
              Model
              <DropdownSelect
                name="Provider and model"
                options={options}
                value={model}
                onValueChange={(value) => { if (value !== model) edit({ model: value, effort: null }) }}
                hierarchy="secondary"
                disabled={!state.models.length || settings.busy}
              />
            </div>
            {selected && (selected.efforts.length > 0 || effort !== null) && (
              <div className={styles.executionField}>
                Reasoning effort
                <ManagedEffort model={selected} effort={effort} disabled={settings.busy} onChange={(effort) => edit({ effort })} />
              </div>
            )}
          </> : <>
            <div className={styles.executionSettings}>
              {cadence !== 'cron' && cadence !== 'half-hour' && <label>
                Schedule time
                <Input type="time" value={time} onChange={(e) => edit({ time: e.target.value })} disabled={settings.busy} />
              </label>}
              <div className={styles.executionField}>
                Repeat
                <ManagedRepeat cadence={cadence} disabled={settings.busy} onChange={(cadence) => edit({ cadence })} />
              </div>
            </div>
            {cadence === 'cron' && <ManagedCron value={cron} disabled={settings.busy} onChange={(cron) => edit({ cron })} />}
            {cadence === 'custom' && <ManagedDays days={days} disabled={settings.busy} onChange={(days) => edit({ days })} />}
            <SlackFields value={slackCheck} disabled={settings.busy} onChange={slackCheck => edit({ slackCheck })} />
            <span>{state.timeZone}{cadence !== 'cron' && cadence !== 'half-hour' && !slackCheck && ' · Leave the time blank for manual runs.'}</span>
            <span>Checks run while Orbit is open. Orbit catches up only the latest missed time today.</span>
          </>}
          {newSession && state.runId && <span>The next run starts a new session.</span>}
          {blocked && <strong>Wait for the current run to finish before approving.</strong>}
          <div className={styles.line}>
            {reviewing ? <>
              <Button hierarchy="ghost" disabled={settings.busy} onClick={() => setReview(undefined)}>Back</Button>
              {!blocked && <Button hierarchy="primary" disabled={invalid} onClick={() => selected && void settings.run(async () => {
                await api.configure(ref, token, { folder, provider: selected.provider, model: selected.id, effort, ...schedule.timing }, review.project, { enable, timeZone: review.timeZone })
                cancel()
              })}>{stale ? 'Approve revision ' + revision : 'Approve settings'}</Button>}
            </> : setup && view === 'workspace' ?
              <Button hierarchy="primary" disabled={!folder || !selected || !!modelError || settings.busy} onClick={() => setPage('schedule')}>Continue</Button>
            : <>
              <Button hierarchy="ghost" disabled={settings.busy} onClick={() => setup ? setPage('workspace') : cancel()}>
                {setup ? 'Back' : dirty ? 'Discard edits' : 'Done'}
              </Button>
              {(dirty || stale) && <Button hierarchy="primary" disabled={invalid} onClick={beginReview}>Review changes</Button>}
            </>}
          </div>
        </div>}
        {changed && <span>Save the draft before approval. {saved?.enabled && 'Saving pauses the current schedule.'}</span>}
        {formStale && <div role="alert">The saved settings changed. Reload to discard your edits, or keep them and review all differences.
          <Button hierarchy="ghost" onClick={cancel}>Reload settings</Button>
          <Button hierarchy="secondary" onClick={() => { setForm({ ...form, token }); setReview(undefined) }}>Keep my edits</Button>
        </div>}
        <CapabilityRequirements instructions={instructions} provider={modelError ? undefined : selected?.provider}
          schedule={scheduleState} slackScreening={!!slackCheck} hasConversation={!newSession && !!state.runId} />
      </>}
      {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
      {state && <InspectorHistory state={state} openRun={openRun} draft={ref} snapshot={snapshot} investigation={investigation} />}
    </section>
  )
}

const scheduleRequirements = {
  missing: 'Optional for manual runs. Choose a schedule time or cron expression for automatic checks.',
  invalid: 'Setup needed. Complete the schedule settings.',
  off: '',
  enabled: 'Delivery unverified. Review the recent runs to confirm the check ran.',
}

const CapabilityRequirements = memo(function CapabilityRequirements({ instructions, provider, schedule, slackScreening, hasConversation }: {
  instructions: string
  provider?: CliProvider
  schedule: keyof typeof scheduleRequirements
  slackScreening: boolean
  hasConversation: boolean
}) {
  const visible = useDocumentVisible()
  const covered = useCovered()
  const requirements = useMemo(() => {
    if (!visible || covered) return []
    const rows: { id: CapabilityId; title: string; detail: string }[] = []
    const add = (id: CapabilityId, detail?: string) => {
      const entry = capabilityById(id)
      if (!entry) return
      const resolved = detail === undefined && provider ? resolveCapability(entry, { provider }) : undefined
      rows.push({ id, title: entry.title, detail: detail ?? (
        !resolved ? 'Setup needed. Choose an available model to review its requirements.'
          : resolved.supported ? 'Access unverified. ' + resolved.guidance : resolved.guidance
      ) })
    }
    if (schedule !== 'off' && (schedule === 'invalid' || slackScreening || /\b(?:(?:weekly|daily|monthly|recurring|scheduled) (?:checks?|runs?)|(?:run|check|repeat) (?:daily|weekly|monthly)|every (?:day|week|month|morning|weekday))\b/i.test(instructions)))
      add('managed-schedule', scheduleRequirements[schedule])
    if (/\b(?:(?:previous|prior|earlier|last) (?:reports?|checks?|runs?|results?)|baseline)\b/i.test(instructions))
      add('managed-history', hasConversation
        ? 'Baseline unverified. Review the last completed check in this conversation for comparable evidence.'
        : 'Baseline unverified. A new conversation may have no previous report.')
    if (slackScreening)
      add('managed-slack', schedule === 'invalid'
        ? 'Setup needed. Set a schedule and complete the Slack screening fields.'
        : 'Access unverified. Slack screening requires an authorized Codex connection.')
    if (/\bchrome\b/i.test(instructions)) add('chrome')
    else if (/\bbrows(?:er|ing)\b/i.test(instructions)) add('browser')
    if (/\b(?:slack|gmail|email|google drive|notion|github|linear|external sources?)\b/i.test(instructions))
      add('connectors')
    return rows
  }, [instructions, provider, schedule, slackScreening, hasConversation, visible, covered])
  if (!requirements.length) return null
  return (
    <section aria-label="Capability requirements" className={styles.checks}>
      <strong className={styles.heading}><ClipboardList size={16} />Requirements</strong>
      <ul className={styles.requirements}>
        {requirements.map(({ id, title, detail }) => (
          <Text as="li" key={id} variant="body-sm" tone="secondary">
            <strong>{title}</strong>
            {detail}
          </Text>
        ))}
      </ul>
    </section>
  )
})
