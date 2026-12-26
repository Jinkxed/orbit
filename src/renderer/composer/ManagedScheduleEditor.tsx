import { Button, DropdownSelect, Input, Text } from '@orbit/design-system'
import { ArrowUpRight, FolderOpen, Play } from 'lucide-react'
import { useState } from 'react'
import { hasManagedSchedule, managedModelError, type ManagedBridge, type ManagedConfig, type ManagedDraft, type ManagedState } from '../../shared/managedRuns'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { folderName } from '../board/folders'
import { useAction } from '../state/useAction'
import { ManagedRunHistory } from '../agents/ManagedRunHistory'
import { MANAGED_SESSION_CHANGE, scheduleLabel, SlackFields, managedDate, ManagedCron, scheduleEdit, timingForm, ManagedDays, ManagedEffort, ManagedRepeat, ScheduleApproval, type ScheduleReview } from '../agents/ManagedScheduleFields'
import { ManagedInstructions, ManagedScheduleReview } from './ManagedScheduleReview'
import styles from './ManagedScheduleCard.module.css'

const modelKey = ({ provider, id }: Pick<ManagedState['models'][number], 'provider' | 'id'>) => `${provider}/${id}`

export function ManagedScheduleEditor({ api, draft, state, readError, close, openRun, action }: {
  api: ManagedBridge
  draft: ManagedDraft
  state: ManagedState
  readError: string | null
  close(): void
  openRun(id: string): void
  action: ReturnType<typeof useAction>
}) {
  // A slow handoff must not lock the dialog and block access to Stop.
  const launch = useAction()
  const saved = state.binding
  const status = !saved?.approved ? 'Draft' : saved.enabled ? 'Active' : hasManagedSchedule(saved) ? 'Paused' : 'Manual'
  const token = saved?.token ?? null
  const savedModel = saved ? modelKey({ provider: saved.provider, id: saved.model }) : ''
  const savedEffort = saved?.effort ?? null
  const [form, setForm] = useState(() => ({
    token, folder: saved?.folder ?? '', model: savedModel, effort: savedEffort,
    ...timingForm(saved),
  }))
  const [review, setReview] = useState<ScheduleReview & { config: ManagedConfig } | null>(null)
  const [reset, setReset] = useState(false)
  const stale = token !== form.token
  const schedule = scheduleEdit(form, saved, draft.revision)
  const newSession = form.folder !== (saved?.folder ?? '') || form.model !== savedModel || form.effort !== savedEffort
  const dirty = newSession || schedule.dirty
  const selected = state.models.find((m) => modelKey(m) === form.model)
  const options = [{ value: '', label: 'Choose a model' }, ...state.models.map((m) => ({
    value: modelKey(m), label: `${PROVIDER_NAME[m.provider]} · ${m.label}`,
  }))]
  if (saved && form.model === savedModel && !selected)
    options.push({ value: savedModel, label: `${PROVIDER_NAME[saved.provider]} · ${saved.model} (unavailable)` })
  const modelError = form.model ? managedModelError(selected, form.effort) : null
  const enable = hasManagedSchedule(schedule.timing) && (form.enableOverride ?? review?.enable ?? false)
  const error = readError ?? action.error ?? launch.error ?? (stale ? 'Run settings changed. Close and reopen to use the latest settings.' : modelError)
  const unavailable = !!readError || stale || action.busy || launch.busy
  const apply = (work: () => Promise<void>) => void action.run(async () => {
    await work()
    close()
  })

  if (review) return (
    <>
      <div className={styles.reviewBody}>
        <Text variant="body-emphasis-sm" as="h3">Review proposed settings</Text>
        <ManagedScheduleReview draft={draft} config={{ ...review.config, folder: review.project.folder }} timeZone={review.timeZone} showAgent={false} />
      </div>
      {hasManagedSchedule(review.config) && <ScheduleApproval enabled={enable} disabled={unavailable}
        onChange={enableOverride => setForm({ ...form, enableOverride })} />}
      <div className={styles.footer}>
        {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
        <Button hierarchy="ghost" disabled={action.busy} onClick={() => setReview(null)} autoFocus>Back to editing</Button>
        <Button hierarchy="primary" disabled={unavailable || !!modelError} onClick={() => apply(() => api.configure(draft, token, review.config, review.project, { enable, timeZone: review.timeZone }))}>
          Approve revision {draft.revision}
        </Button>
      </div>
    </>
  )

  if (reset && saved) return (
    <>
      <Text variant="body-sm">Detach the current session and pause the schedule. The next run starts a new session.</Text>
      {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
      <div className={styles.footer}>
        <Button hierarchy="ghost" disabled={action.busy} onClick={() => setReset(false)} autoFocus>Back to editing</Button>
        <Button hierarchy="primary" disabled={unavailable || state.busy} onClick={() => apply(() => api.resetSession(draft, saved.token))}>
          Use new session and pause
        </Button>
      </div>
    </>
  )

  return (
    <>
      <div className={styles.actions}>
        <Text variant="body-sm" tone="secondary">
          <strong>{status}</strong>
          {saved && <> · {scheduleLabel(saved)}</>}
          {saved?.enabled && state.nextAt != null && <> · Next run {managedDate(state.nextAt, state.timeZone)}</>}
        </Text>
        {saved?.approved && (
          <Button hierarchy="secondary" size="sm" startIcon={<Play />} disabled={unavailable || dirty || !state.canRun}
            onClick={() => void launch.run(() => api.runNow(draft, saved.token))}>
            {launch.busy ? 'Starting…' : 'Run now'}
          </Button>
        )}
      </div>
      {(error ?? state.error) && <Text variant="body-sm" tone="system-destructive" role="alert">{error ?? state.error}</Text>}
      <div className={styles.details}>
        <div className={styles.fields}>
          <div className={styles.field}>
            <Text variant="body-emphasis-sm" as="span">Project folder</Text>
            <Button className={styles.folder} startIcon={<FolderOpen />} title={form.folder || undefined}
              aria-label={form.folder ? `Project folder: ${folderName(form.folder)}. Choose project folder` : 'Choose project folder'}
              disabled={unavailable} onClick={() => void action.run(async () => {
                const folder = await api.chooseFolder()
                if (folder) setForm((prev) => ({ ...prev, folder }))
              })}>
              {form.folder ? folderName(form.folder) : 'Choose folder…'}
            </Button>
          </div>
          <div className={styles.field}>
            <Text variant="body-emphasis-sm" as="span">Model</Text>
            <DropdownSelect name="Model" options={options} hierarchy="secondary" value={form.model}
              disabled={unavailable || !state.models.length}
              onValueChange={(model) => setForm((prev) => model === prev.model ? prev : { ...prev, model, effort: null })} />
          </div>
          {selected && (selected.efforts.length > 0 || form.effort !== null) && (
            <div className={styles.field}>
              <Text variant="body-emphasis-sm" as="span">Reasoning effort</Text>
              <ManagedEffort model={selected} effort={form.effort} disabled={unavailable}
                onChange={(effort) => setForm((prev) => ({ ...prev, effort }))} />
            </div>
          )}
          <div className={styles.repeat}>
            <div className={styles.field}>
              <Text variant="body-emphasis-sm" as="span">Repeat</Text>
              <ManagedRepeat cadence={form.cadence} disabled={unavailable}
                onChange={(cadence) => setForm((prev) => ({ ...prev, cadence }))} />
            </div>
            {form.cadence !== 'cron' && form.cadence !== 'half-hour' && <label className={styles.field}>
              <Text variant="body-emphasis-sm" as="span">Local time</Text>
              <Input type="time" value={form.time} disabled={unavailable}
                onChange={(event) => setForm({ ...form, time: event.target.value })} />
            </label>}
          </div>
          {form.cadence === 'cron' && <ManagedCron value={form.cron} disabled={unavailable}
            onChange={(cron) => setForm((prev) => ({ ...prev, cron }))} />}
          {form.cadence === 'custom' && <ManagedDays days={form.days} disabled={unavailable}
            onChange={(days) => setForm((prev) => ({ ...prev, days }))} />}
          <SlackFields value={form.slackCheck} disabled={unavailable}
            onChange={slackCheck => setForm(prev => ({ ...prev, slackCheck }))} />
          <Text variant="body-sm" tone="tertiary">
            {form.cadence !== 'cron' && form.cadence !== 'half-hour' && 'Leave time blank for manual runs. '}Orbit uses Auto permissions while open and catches up only the latest missed time today.
          </Text>
        </div>
        <ManagedInstructions draft={draft} />
      </div>
      {state.runId && (
        <section className={styles.history} aria-label="Current session">
          {state.status && <Text variant="body-sm" tone="secondary">{state.status}</Text>}
          <div className={styles.actions}>
            <Button hierarchy="ghost" endIcon={<ArrowUpRight />} onClick={() => openRun(state.runId!)}>Open session</Button>
            {saved?.approved && <Button hierarchy="ghost" disabled={unavailable || state.busy || dirty}
              onClick={() => setReset(true)}>Use a new session…</Button>}
          </div>
        </section>
      )}
      <ManagedRunHistory state={state} openRun={openRun} />
      {newSession && state.runId && <Text variant="body-sm" tone="secondary">{MANAGED_SESSION_CHANGE}</Text>}
      <div className={styles.footer}>
        <Button hierarchy="ghost" disabled={action.busy} onClick={close}>{dirty ? 'Cancel' : 'Close'}</Button>
        {saved && hasManagedSchedule(saved) && !dirty && (saved.enabled || saved.approved) &&
          <Button hierarchy={saved.enabled ? 'secondary' : 'primary'} disabled={unavailable || (!saved.enabled && (!selected || !!modelError))}
            onClick={() => apply(() => api.schedule(draft, saved.token, !saved.enabled))}>
            {saved.enabled ? 'Pause schedule' : 'Enable schedule'}
          </Button>}
        {(!saved?.approved || dirty) && (
          <Button hierarchy="primary" disabled={unavailable || !selected || !!modelError || !form.folder || schedule.invalid}
            onClick={() => selected && void action.run(async () => {
              const config = {
                folder: form.folder, provider: selected.provider, model: selected.id, effort: form.effort,
                ...schedule.timing,
              }
              setReview({ ...await schedule.review(api, config.folder), config })
            })}>
            Review changes
          </Button>
        )}
      </div>
    </>
  )
}
