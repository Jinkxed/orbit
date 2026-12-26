import { DropdownSelect, Text } from '@orbit/design-system'
import { backgroundAgent, runnable } from '../../shared/agents'
import {
  FOR_YOU_DEFAULTS,
  FOR_YOU_MODE_KEY,
  FOR_YOU_MODEL_KEY,
  FOR_YOU_PROVIDER_KEY,
  FOR_YOU_PROVIDERS,
  type ForYouMode,
  type ForYouProvider,
  forYouChoice,
  forYouMode,
  isForYouProvider,
} from '../../shared/foryou'
import { listedModels, modelKey } from '../../shared/models'
import type { OrbitBridge } from '../../shared/types'
import { SettingRow } from './SettingRow'
import styles from './Settings.module.css'
import { SettingsError, StaleNote } from './HousekeepingPicker'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'
import { useSettingsChoice } from '../state/useSettingsChoice'

const MODES: { value: ForYouMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'edits', label: 'Edits the list' },
  { value: 'suggests', label: 'Suggests only' },
]

/** The provider's models Chad's checklist shows, in its order, and the stored one whether shown or not (listedModels). */
const modelsOf = (provider: ForYouProvider, shown: Record<string, boolean>, stored: string) =>
  listedModels(provider, shown, stored).map((m) => ({ value: m.id, label: m.label }))

/** The Tasks settings as stored, each null when unset. */
interface Stored {
  mode: string | null
  provider: string | null
  model: string | null
}

const UNSET: Stored = { mode: null, provider: null, model: null }

const readStored = async (settings: OrbitBridge['settings']): Promise<Stored> => {
  const [mode, provider, model] = await Promise.all(([FOR_YOU_MODE_KEY, FOR_YOU_PROVIDER_KEY, FOR_YOU_MODEL_KEY] as const).map((key) => settings.get(key)))
  return { mode: mode ?? null, provider: provider ?? null, model: model ?? null }
}

/**
 * The Tasks section of Settings: the mode, and the provider and model the Tasks session runs on, shown as main
 * reads them (forYouChoice). A pick is written at once, and a failed write shows the choice as it still is, with why.
 * Switching provider resets the model to that provider's default. Its models are the ones Settings > Providers' checklist
 * shows for that provider, and the stored one whether shown or not. It offers the providers that can run (any not found
 * missing); a stored one whose agent is missing stays shown and says what runs instead.
 */
export function ForYouSettings({ settings, onSaving }: {
  settings: OrbitBridge['settings']
  onSaving?(saving: boolean): void
}) {
  const { detected, preferred: fallback, stored: preference } = useAgents()
  const preferred = backgroundAgent(preference, fallback)
  const { shown: modelsShown } = useModels()
  const { value: stored, loaded, write, error } = useSettingsChoice(settings, UNSET, readStored, onSaving)
  const mode = forYouMode(stored.mode)
  const { shown, stale } = forYouChoice(stored, preferred, detected)
  const available = runnable(FOR_YOU_PROVIDERS, shown.provider, detected)
  const providers = [
    ...(shown.provider === null ? [{ value: '', label: available.length ? 'Choose a provider' : 'Unavailable' }] : []),
    ...available.map((value) => ({ value, label: PROVIDER_NAME[value] })),
  ]
  const provider = shown.provider

  const pickProvider = (value: string) => {
    if (!isForYouProvider(value) || value === shown.provider) return
    const model = FOR_YOU_DEFAULTS[value].model
    write({ ...stored, provider: value, model }, [
      [FOR_YOU_PROVIDER_KEY, value],
      [FOR_YOU_MODEL_KEY, model],
    ])
  }

  return (
    <div role="group" aria-label="Tasks" className={styles.group}>
      <SettingRow label="Mode" hint="Let Orbit edit your task list, suggest changes for review or leave it alone.">
        <DropdownSelect
          disabled={!loaded}
          name="Mode"
          options={MODES}
          value={mode}
          onValueChange={(v) => write({ ...stored, mode: v }, [[FOR_YOU_MODE_KEY, v]])}
          hierarchy="secondary"
        />
      </SettingRow>
      <SettingRow label="Provider" hint="Switching providers resets the task model to that provider’s default.">
        <DropdownSelect disabled={!loaded || !available.length} name="Provider" options={providers} value={provider ?? ''} onValueChange={pickProvider} hierarchy="secondary" />
      </SettingRow>
      {stale && <StaleNote stale={stale} using={preferred} />}
      {provider !== null && shown.model !== null && (
        <SettingRow label="Model" hint="Only the Tasks session uses this choice.">
          <DropdownSelect
            disabled={!loaded}
            name="Model"
            options={modelsOf(provider, modelsShown, shown.model)}
            value={shown.model}
            onValueChange={(v) => {
              const model = modelKey(v, provider)
              write({ ...stored, model }, [[FOR_YOU_MODEL_KEY, model]])
            }}
            hierarchy="secondary"
          />
        </SettingRow>
      )}
      {loaded && provider === null && (
        <Text variant="body-sm" tone="tertiary">Tasks needs Claude, Codex or Gemini to update your list.</Text>
      )}
      {error && <SettingsError error={error} />}
    </div>
  )
}
