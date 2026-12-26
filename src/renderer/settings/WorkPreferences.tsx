import { DropdownSelect, Text } from '@orbit/design-system'
import { useCallback, useEffect, useState, type ComponentProps } from 'react'
import { APPROVAL_HOOK_KEYS, HOOK_PROVIDERS } from '../../shared/approvalHook'
import { isDelegationStrategy } from '../../shared/delegation'
import { AUTOMATIC_TICKETS_NOTICE, ticketCompletion } from '../../shared/ticketBehavior'
import type { OrbitBridge } from '../../shared/types'
import { CROSS_NOTICE, workChoices } from '../../shared/workPreferences'
import { useSettingsChoice } from '../state/useSettingsChoice'
import { ApprovalHookSettings } from './ApprovalHookSettings'
import { STRATEGY_HINT, useDelegationChoice } from './DelegationSettings'
import { ForYouSettings } from './ForYouSettings'
import { HousekeepingPicker, SettingsError } from './HousekeepingPicker'
import { SettingRow } from './SettingRow'
import { ProjectTicketDestination } from './TrackerSettings'
import styles from './Settings.module.css'
import css from './WorkPreferences.module.css'

type Settings = OrbitBridge['settings']
type SimpleChoice = 'tickets' | 'completion' | 'finished' | 'blocked' | 'approval' | 'replies'
type ChoiceName = SimpleChoice | 'delegation' | 'crossProvider'

function Choice({ name, current, disabled, save, automatic }: {
  name: ChoiceName
  current: string
  automatic?: boolean
  disabled: boolean
  save(next: string): void
}) {
  const choice = workChoices[name]
  const values = automatic && name === 'completion' ? choice.values.filter(value => value !== 'inherit') : choice.values
  return (
    <SettingRow label={choice.label} hint="">
      <DropdownSelect name={choice.label} hierarchy="secondary" disabled={disabled}
        options={values.map(value => ({ value, label: choice.labels[value]! }))}
        value={current} onValueChange={save} />
    </SettingRow>
  )
}

type Saving = (delta: number) => void
function useSaving(saving: boolean, report: Saving) {
  useEffect(() => {
    if (!saving) return
    report(1)
    return () => report(-1)
  }, [saving, report])
}

function usePreference(settings: Settings, name: SimpleChoice, report: Saving) {
  const choice = workChoices[name]
  const read = useCallback(async (store: Settings) => {
    const stored = await store.get(choice.key)
    return choice.values.find(value => value === stored) ?? choice.fallback
  }, [choice])
  const { value, loaded, write, saving, error } = useSettingsChoice<string>(settings, choice.fallback, read)
  useSaving(saving, report)
  const row = (disabled = false, current = value, automatic = false) => (
    <>
      <Choice name={name} current={current} automatic={automatic} disabled={!loaded || saving || disabled}
        save={next => write(next, [[choice.key, next]])} />
      {error && <SettingsError error={error} />}
    </>
  )
  return { value, loaded, saving, row }
}

type EditorProps = { settings: Settings; report: Saving }

function Preference({ name, settings, report }: EditorProps & { name: SimpleChoice }) {
  return usePreference(settings, name, report).row()
}

const ticketModeNotes: Record<string, string> = {
  inherit: 'Agents follow the project’s ticket rules.',
  automatic: AUTOMATIC_TICKETS_NOTICE,
  ask: 'Agents ask before each ticket change or disclosure.',
  requested: 'Agents act on tickets only when you ask.',
  off: 'Agents leave tickets alone.',
}

function TicketChoices({ settings, report }: EditorProps) {
  const mode = usePreference(settings, 'tickets', report)
  const completion = usePreference(settings, 'completion', report)
  const effectiveCompletion = ticketCompletion(mode.value, completion.value) ?? 'inherit'
  return (
    <>
      {mode.row()}
      {completion.row(!mode.loaded || mode.saving || mode.value === 'off', effectiveCompletion, mode.value === 'automatic')}
      {mode.loaded && <p>{ticketModeNotes[mode.value]}</p>}
    </>
  )
}

function Delegation({ settings, report }: EditorProps) {
  const { value, loaded, save, saving, error } = useDelegationChoice(settings)
  useSaving(saving, report)
  return (
    <section>
      <h3>Working together</h3>
      <Choice name="delegation" current={value.strategy} disabled={!loaded || saving}
        save={strategy => { if (isDelegationStrategy(strategy)) save({ strategy }) }} />
      <p>{STRATEGY_HINT[value.strategy]}. Extra agents can increase usage.</p>
      <Choice name="crossProvider" current={value.crossProvider ? 'on' : 'off'} disabled={!loaded || saving}
        save={next => save({ crossProvider: next === 'on' })} />
      <p>{value.crossProvider ? CROSS_NOTICE : 'Shared work stays with the selected provider.'}</p>
      {error && <SettingsError error={error} />}
    </section>
  )
}

export interface WorkProps {
  settings: Settings
  approvalHook?: OrbitBridge['approvalHook']
  onSaving?(busy: boolean): void
  projectTickets?: ComponentProps<typeof ProjectTicketDestination>
  version?(key: string): string
}

export function WorkPreferences({ settings, approvalHook, onSaving, projectTickets, version = key => key }: WorkProps) {
  const [tasks, setTasks] = useState(false)
  const [housekeeping, setHousekeeping] = useState(false)
  const [claude, setClaude] = useState(false)
  const [codex, setCodex] = useState(false)
  const [pending, setPending] = useState(0)
  const report = useCallback((delta: number) => setPending(n => n + delta), [])
  const pick = (name: SimpleChoice) => (
    <Preference key={version(workChoices[name].key)} name={name} settings={settings} report={report} />
  )
  const busy = tasks || housekeeping || claude || codex || pending > 0
  useEffect(() => onSaving?.(busy), [busy, onSaving])
  return (
    <div className={styles.compactRows}>
      <Text variant="body-sm" tone="secondary" className={css.tip}>
        You can also ask in a session. Try “Suggest changes to my tasks and notify me when work finishes.” Review the changes on your Mac before saving.
      </Text>
      <div className={css.grid}>
        <Delegation key={version('delegation')} settings={settings} report={report} />
        <section>
          <h3>Project tickets</h3>
          <TicketChoices key={version('tickets')} settings={settings} report={report} />
          {projectTickets && <ProjectTicketDestination {...projectTickets} />}
        </section>
        <section>
          <h3>Personal tasks</h3>
          <ForYouSettings key={version('foryou')} settings={settings} onSaving={setTasks} />
          <p>After each turn, Orbit can update your list or suggest changes for review.</p>
        </section>
        <section role="group" aria-label="Housekeeping">
          <h3>Session assistance</h3>
          <HousekeepingPicker key={version('housekeeping.backend')} settings={settings} onSaving={setHousekeeping} />
          {pick('replies')}
          <p>Housekeeping titles sessions and flags follow-ups. Suggested replies use your latest prompt and the response.</p>
        </section>
        <section>
          <h3>Desktop notifications</h3>
          {pick('finished')}
          {pick('blocked')}
          {pick('approval')}
          <p>Reminders and notifications you request still come through.</p>
        </section>
        {approvalHook && <section>
          <h3>Outside sessions</h3>
          <p>Bring tool requests to Needs you. Each switch controls a hook in that provider’s settings. You still decide what to allow.</p>
          {HOOK_PROVIDERS.map(provider => (
            <ApprovalHookSettings key={version(APPROVAL_HOOK_KEYS[provider])} settings={settings} approvalHook={approvalHook}
              provider={provider} onSaving={provider === 'claude' ? setClaude : setCodex} />
          ))}
        </section>}
      </div>
    </div>
  )
}
