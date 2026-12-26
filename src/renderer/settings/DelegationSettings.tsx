import { DropdownSelect, InputControlItem, RadioGroup, Table, Text } from '@orbit/design-system'
import { CROSS_NOTICE } from '../../shared/workPreferences'
import { foundMissing } from '../../shared/agents'
import {
  DELEGATION_KEY, DELEGATION_ROLES, LIMIT_MAX, LIMIT_MIN, STRATEGIES, delegationRoles, parseDelegation, type DelegationLimits, type DelegationSettings,
  type DelegationStrategy,
} from '../../shared/delegation'
import { catalog, modelKey, modelShown } from '../../shared/models'
import { ON_OFF_OPTIONS } from '../../shared/onOff'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { capitalize } from '../../shared/text'
import { isAutomationProvider, type OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'
import { useOpenRouter } from '../state/useOpenRouter'
import { useSettingsRecord } from '../state/useSettingsChoice'
import styles from './Settings.module.css'

export const STRATEGY_HINT: Record<DelegationStrategy, string> = {
  off: 'No worker usage unless you ask for help',
  conservative: 'Keep most usage with your model. Hand off isolated steps',
  balanced: 'Your model does the main work and can share independent tasks in parallel',
  economy: 'Shift most work, including fixes, to one lower-cost worker',
}

const REPORT_EXAMPLE: Record<DelegationStrategy, string> = {
  off: 'Your model researches, writes and checks the report itself.',
  conservative: 'Your model writes the report and might ask a worker to verify the figures.',
  balanced: 'Your model writes the report while a worker compares sources for an appendix.',
  economy: 'A worker researches, drafts and revises the report. Your model checks the result.',
}

export { CROSS_NOTICE } from '../../shared/workPreferences'

/** Settings and the composer should agree about which models can lead. */
export function useDelegationModels(crossProvider: boolean) {
  const { hidden, raw } = useAgents()
  const { shown } = useModels()
  const router = useOpenRouter()
  return catalog().filter((m) =>
    isAutomationProvider(m.provider) && modelShown(m, shown) && !foundMissing(raw, m.provider)
    && (m.route ? crossProvider && router.offered : !hidden.includes(m.provider)),
  )
}

/** Each worker limit and its row's label. */
const LIMITS: { key: keyof DelegationLimits; label: string }[] = [
  { key: 'total', label: 'Workers per request' },
  { key: 'concurrent', label: 'Workers at once' },
  { key: 'followUps', label: 'Follow-ups per worker' },
]

const counts = (min: number, max: number) =>
  Array.from({ length: max - min + 1 }, (_, i) => ({ value: String(min + i), label: String(min + i) }))

export function useDelegationChoice(settings: OrbitBridge['settings']) {
  const { value, save, ...state } = useSettingsRecord(settings, DELEGATION_KEY, parseDelegation)
  return { ...state, value, save: (change: Partial<DelegationSettings>) => save({ ...value, ...change }) }
}

export function DelegationPanel({ settings }: { settings: OrbitBridge['settings'] }) {
  const { value, loaded, save, error } = useDelegationChoice(settings)
  const models = useDelegationModels(value.crossProvider)
  if (!loaded) return error ? <SettingsError error={error} /> : null
  return (
    <>
      <div className={styles.themeLevel}>
        <Text variant="body-title-md" as="h3">Default strategy</Text>
        <RadioGroup aria-label="Default delegation" className={styles.themeList}>
          {STRATEGIES.map((strategy) => (
            <InputControlItem
              key={strategy}
              className={styles.strategy}
              aria-label={capitalize(strategy)}
              aria-description={STRATEGY_HINT[strategy] + '. ' + REPORT_EXAMPLE[strategy]}
              state={strategy === value.strategy ? 'selected' : 'enabled'}
              onToggle={() => save({ strategy })}
              label={
                <span className={styles.strategyCopy}>
                  <Text as="span" variant="body-sm" tone="primary">
                    <b>{capitalize(strategy)}</b> · {STRATEGY_HINT[strategy]}
                  </Text>
                  <Text as="span" variant="body-sm" tone="secondary">{REPORT_EXAMPLE[strategy]}</Text>
                </span>
              }
            />
          ))}
        </RadioGroup>
        <Text variant="body-sm" tone="secondary">
          <b>Usage</b> · Your model decides when to delegate. Sharing context and checking results use extra tokens. Even Economy can cost more, especially on small tasks.
        </Text>
      </div>
      <div className={styles.group}>
        <div className={styles.row}>
          <Text variant="body-emphasis-sm">Allow cross-provider delegation</Text>
          <DropdownSelect
            name="Cross-provider delegation" options={ON_OFF_OPTIONS} hierarchy="secondary"
            value={value.crossProvider ? 'on' : 'off'} onValueChange={(v) => save({ crossProvider: v === 'on' })}
          />
        </div>
        <Text variant="body-sm" tone="secondary">
          {value.crossProvider ? CROSS_NOTICE : 'Tasks stay with the selected provider. OpenRouter is unavailable because its routes can change.'}
        </Text>
        {error && <SettingsError error={error} />}
      </div>
      <div className={styles.group}>
        {LIMITS.map(({ key, label }) => (
          <div key={key} className={styles.row}>
            <Text variant="body-emphasis-sm">{label}</Text>
            <DropdownSelect
              name={label} options={counts(LIMIT_MIN[key], LIMIT_MAX[key])} hierarchy="secondary"
              value={String(value.limits[key])} onValueChange={(v) => save({ limits: { ...value.limits, [key]: Number(v) } })}
            />
          </div>
        ))}
        <Text variant="body-sm" tone="secondary">
          A lead sends follow-ups to redirect or correct a worker instead of starting a new one.
        </Text>
      </div>
      <div className={styles.themeLevel}>
        <Text variant="body-title-md" as="h3">Model roles</Text>
        <Text variant="body-sm" tone="secondary">
          These roles also apply to shifts. Leads assign work. Executors do the work and handle repairs. Reviewers are asked to check it without editing. All workers inherit the lead’s permissions.
        </Text>
      </div>
      <Table aria-label="Delegation roles" paddingY="padding-xs" className={styles.roles}>
        <Table.Head>
          <Table.Row>
            {['Model', ...DELEGATION_ROLES.map(capitalize)].map((name) => (
              <Table.HeaderCell key={name}><Text variant="body-sm" tone="secondary">{name}</Text></Table.HeaderCell>
            ))}
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {models.map((m) => {
            const key = modelKey(m.id, m.provider)
            const current = delegationRoles(value, key)
            const label = m.provider === 'gemini' && key !== m.id ? `${m.label} (${PROVIDER_NAME[m.provider]})` : m.label
            return (
              <Table.Row key={key}>
                <Table.HeaderCell scope="row"><Text variant="body-sm">{label}</Text></Table.HeaderCell>
                {DELEGATION_ROLES.map((role) => {
                  const checked = current.includes(role)
                  return (
                    <Table.Cell key={role}>
                      <InputControlItem
                        variant="checkbox" label={null} aria-label={`${label} · ${capitalize(role)}`}
                        className={styles.role} state={checked ? 'selected' : 'enabled'}
                        onToggle={() => {
                          const next = checked ? current.filter((r) => r !== role) : [...current, role]
                          save({ roles: { ...value.roles, [key]: next } })
                        }}
                      />
                    </Table.Cell>
                  )
                })}
              </Table.Row>
            )
          })}
        </Table.Body>
      </Table>
      <Text variant="body-sm" tone="secondary">
        During delegation, Claude and Antigravity queue follow-ups as separate turns.
      </Text>
    </>
  )
}
