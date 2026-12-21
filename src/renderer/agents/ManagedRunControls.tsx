import { useEffect, useImperativeHandle, useState, type Ref } from 'react'
import { Button, DropdownSelect, Input, Text } from '@orbit/design-system'
import { ArrowUpRight, CalendarClock, FolderOpen } from 'lucide-react'
import { hasManagedSchedule, managedModelError, type ManagedBridge } from '../../shared/managedRuns'
import type { Revision } from '../../shared/portableAgents'
import { PROVIDER_NAME } from '../../shared/providerNames'
import type { OrbitBridge } from '../../shared/types'
import { useAction } from '../state/useAction'
import boardStyles from '../board/Board.module.css'
import styles from './ManagedAgents.module.css'
import { ManagedRunHistory } from './ManagedRunHistory'
import { MANAGED_SESSION_CHANGE, SlackFields, ManagedCron, scheduleEdit, timingForm, ManagedDays, managedDate, ManagedEffort, ManagedRepeat } from './ManagedScheduleFields'
import { useManagedState } from './useManagedState'

const modelKey = (provider: string, id: string) => provider + '/' + id
export function ManagedRunControls({
  api, id, revision, changed, onChange, openRun, refreshRef, onDirty,
}: Revision & {
  api: ManagedBridge
  changed: boolean
  onChange: OrbitBridge['onChange']
  openRun?: (id: string) => void
  refreshRef?: Ref<() => Promise<void>>
  onDirty?: (dirty: boolean) => void
}) {
  const { state, readError, refresh } = useManagedState(api, { id, revision }, onChange)
  useImperativeHandle(refreshRef, () => refresh, [refresh])
  const [form, setForm] = useState<{ token: string | null; folder: string; model: string; effort: string | null } & ReturnType<typeof timingForm>>()
  const [confirmReset, setConfirmReset] = useState(false)
  const settings = useAction()
  const launch = useAction()
  const ref = { id, revision }
  const saved = state?.binding
  const token = saved?.token ?? null
  const savedModel = saved ? modelKey(saved.provider, saved.model) : ''
  const folder = form?.folder ?? saved?.folder ?? ''
  const model = form?.model ?? savedModel
  const savedEffort = saved?.effort ?? null
  const effort = form ? form.effort : savedEffort
  const fields = form ?? timingForm(saved)
  const { time, cadence, days, cron, slackCheck } = fields
  const schedule = scheduleEdit(fields, saved)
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
    setForm({ token: form ? form.token : token, folder, model, effort, time, cadence, days, cron, slackCheck, ...patch })
  const modelError = model ? managedModelError(selected, effort) : null
  const error = readError ?? settings.error ?? modelError ?? state?.error ?? launch.error
  const ready = !dirty && !changed && !stale && !formStale && !readError && !modelError
  return (
    <section aria-label="Local execution" className={styles.execution}>
      <strong className={boardStyles.band}>
        <CalendarClock size={15} color="var(--status-working)" aria-hidden />
        Local execution
      </strong>
      {state && <>
        <div className={styles.actions}>
          <Button hierarchy="secondary" startIcon={<FolderOpen />} disabled={settings.busy} onClick={() => void settings.run(async () => {
            const path = await api.chooseFolder()
            if (path) edit({ folder: path })
          })}>
            Choose project folder
          </Button>
          <span>{folder || 'Choose where the agent will work'}</span>
        </div>
        <div className={styles.executionSettings}>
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
        </div>
        {cadence === 'cron' && <ManagedCron value={cron} disabled={settings.busy} onChange={(cron) => edit({ cron })} />}
        {cadence === 'custom' && <ManagedDays days={days} disabled={settings.busy} onChange={(days) => edit({ days })} />}
        <SlackFields value={slackCheck} disabled={settings.busy} onChange={slackCheck => edit({ slackCheck })} />
        <span>{state.timeZone}</span>
        <Text variant="body-sm" tone="tertiary">
          Uses Auto permissions. Scheduled checks run while Orbit is open, catching up only the latest missed time today.
        </Text>
        {changed && <span>Save your draft changes before approving this revision. {saved?.enabled && 'The approved revision remains scheduled until you save or pause.'}</span>}
        {formStale && <span>Run settings changed while you were editing. <Button hierarchy="ghost" onClick={() => setForm(undefined)}>Reload settings</Button></span>}
        {newSession && state.runId && <span>{MANAGED_SESSION_CHANGE}</span>}
        <div className={styles.actions}>
          {(!saved || stale || dirty) && (
            <Button hierarchy="secondary" disabled={changed || !selected || !!modelError || !folder || schedule.invalid || settings.busy || formStale || !!readError}
              onClick={() => selected && void settings.run(async () => {
                await api.configure(ref, token, { folder, provider: selected.provider, model: selected.id, effort, ...schedule.timing })
                setForm(undefined)
              })}>
              Approve revision {revision}
            </Button>
          )}
          {saved?.enabled && (
            <Button hierarchy="secondary" disabled={settings.busy}
              onClick={() => void settings.run(() => api.schedule(ref, saved.token, false))}>Pause schedule</Button>
          )}
          {saved && !saved.enabled && hasManagedSchedule(saved) && (
            <Button hierarchy="secondary" disabled={!ready || settings.busy || !selected}
              onClick={() => void settings.run(() => api.schedule(ref, saved.token, true))}>Enable schedule</Button>
          )}
          {saved && (
            <Button disabled={!ready || !state.canRun || settings.busy || launch.busy}
              onClick={() => void launch.run(() => api.runNow(ref, saved.token))}>Run now</Button>
          )}
        </div>
        <div role="status">
          {saved?.approved ? `Approved revision ${saved.revision}` : 'Awaiting approval'}
          {saved?.enabled && state.nextAt !== null ? ' · Next run ' + managedDate(state.nextAt, state.timeZone)
            : saved && hasManagedSchedule(saved) ? ' · Schedule paused' : ' · No schedule'}
          {state.status && ' · ' + state.status}
          {dirty && saved && ' · Saved folder: ' + saved.folder}
        </div>
        {state.runId && (
          <div className={styles.actions}>
            {openRun && <Button hierarchy="ghost" endIcon={<ArrowUpRight />} onClick={() => openRun(state.runId!)}>Open session</Button>}
            {saved && !stale && (
              <Button hierarchy="ghost" disabled={state.busy || settings.busy || changed || dirty} onClick={() => {
                if (!confirmReset) setConfirmReset(true)
                else void settings.run(async () => {
                  await api.resetSession(ref, saved.token)
                  setConfirmReset(false)
                })
              }}>{confirmReset ? 'Confirm new session and pause' : 'Use a new session…'}</Button>
            )}
          </div>
        )}
        <ManagedRunHistory state={state} openRun={openRun} />
      </>}
      {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
    </section>
  )
}
