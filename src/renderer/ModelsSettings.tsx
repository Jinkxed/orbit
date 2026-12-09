import { InputControlItem, Text } from '@orbit/design-system'
import { useState } from 'react'
import { modelKey, modelShown, providerCatalog } from '../shared/models'
import type { ModelInfo } from '../shared/models'
import type { CliProvider } from '../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { PROVIDER_NAME } from '../shared/providerNames'
import styles from './Settings.module.css'
import { useModels } from './state/useModels'
import { saveFailed } from './state/useSettingsChoice'

/**
 * A provider's Models line under its row in Settings > Providers, beside its Chrome and Phone lines: a checkbox per model
 * its CLI lists (providerCatalog, never a retired one, which only stored runs still name), current ones first, then older
 * ones from a row of their own. A box is checked when
 * the model shows in pickers (modelShown); a click shows or hides it at once and stores it (useModels' setShown), and a
 * failed write puts the box back and says it was not saved.
 */
export function ModelsSettings({ provider }: { provider: CliProvider }) {
  const { shown, setShown } = useModels()
  const [error, setError] = useState<string | null>(null)
  const models = providerCatalog(provider).filter((m) => !m.retired)
  const firstOlder = models.findIndex((m) => m.current === false)
  const toggle = (model: ModelInfo) => {
    setError(null)
    setShown(modelKey(model.id, model.provider), !modelShown(model, shown)).catch((err: unknown) => setError(saveFailed(err)))
  }
  return (
    <>
      <div className={styles.line}>
        <Text variant="body-sm" tone="tertiary" className={styles.modelsLabel}>
          Models
        </Text>
        <div role="group" aria-label={`${PROVIDER_NAME[provider]} models`} className={styles.models}>
          {models.map((model, i) => (
            <InputControlItem
              key={model.id}
              variant="checkbox"
              className={styles.model}
              data-older-start={i === firstOlder || undefined}
              label={
                <Text as="span" variant="body-sm" tone="inherit">
                  {model.label}
                </Text>
              }
              state={modelShown(model, shown) ? 'selected' : 'enabled'}
              onToggle={() => toggle(model)}
            />
          ))}
        </div>
      </div>
      {error && <SettingsError error={error} />}
    </>
  )
}
