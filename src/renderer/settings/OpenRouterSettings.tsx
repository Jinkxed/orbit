import { Button, Input, Text } from '@orbit/design-system'
import { ArrowUpRight } from 'lucide-react'
import { useContext, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { foundMissing } from '../../shared/agents'
import { formatUsd } from '../../shared/cost'
import { errorMessage } from '../../shared/errors'
import { OPENROUTER_KEYS_URL, OPENROUTER_NAME, OPENROUTER_ROUTING_URL, type OpenRouterStatus } from '../../shared/openrouter'
import { SettingsError } from './HousekeepingPicker'
import { ModelsSettings } from './ModelsSettings'
import { OpenExternal } from '../openExternal'
import { BandHeader, UsageLine } from '../ProviderBand'
import styles from './Settings.module.css'
import { useAgents } from '../state/useAgents'
import { useAction } from '../state/useAction'
import { useOpenRouter } from '../state/useOpenRouter'
import { saveFailed } from '../state/useSettingsChoice'
import { failedLine } from '../usage/format'

/** What the band's row says of the key: where it comes from, or that there is none (Checking until first read). */
export function keySourceLine(status: OpenRouterStatus | null): string {
  if (!status) return 'Checking'
  if (status.source === 'keychain') return 'Key saved in Keychain'
  if (status.source === 'shell') return 'Using OPENROUTER_API_KEY from your shell'
  return 'No key'
}

/** What a missing Codex leaves of the band: OpenRouter's models run as Codex sessions. */
export const OPENROUTER_NEEDS_CODEX = "OpenRouter's models run on Codex. Install the ChatGPT app to use them."

/**
 * OpenRouter's band in Settings > Providers, after the agent CLIs' and shaped like them: its mark and name, where its key
 * comes from, and a Show box (`openrouter.shown`), which hides its models from every picker. Shown, it lists the key's
 * spend as OpenRouter reports it, read as the band opens (today, this week, this month, and what is left of a limit), or
 * why it could not be read, then its lines: Key (with a key in use, Key set, Edit and, while the saved key is the one
 * used, Remove; with none, or while editing, a field that saves to the Keychain, saying why a key was refused and closing
 * on success, and a link to make one), Routing (OpenRouter's own cost tier and allowed models
 * for Auto and Auto Code, which Orbit does not set) and the Auto and Auto Code checklist (ModelsSettings), or, while
 * Codex is not installed, that its models need it.
 */
export function OpenRouterSettings() {
  const { status, hidden, setHidden, saveKey, removeKey, refresh } = useOpenRouter()
  const { raw } = useAgents()
  const openExternal = useContext(OpenExternal)
  const [key, setKey] = useState('')
  // Replacing a key in use: the field shows in place of Key set until a save or Cancel.
  const [editing, setEditing] = useState(false)
  const { run, busy, error } = useAction()
  // A failed Show write or spend read, said under the row so it shows whether or not the band is shown.
  const [bandError, setBandError] = useState<string | null>(null)
  const shown = !hidden

  // The spend is read as the band opens (main never reads it at launch), once there is a key to read it with.
  const spendRead = useRef(false)
  const hasKey = status?.source != null
  useEffect(() => {
    if (!hasKey || spendRead.current) return
    spendRead.current = true
    refresh().catch((err: unknown) => setBandError(`Could not read the spend: ${errorMessage(err)}`))
  }, [hasKey, refresh])
  // A key that goes (removed elsewhere) ends any edit of it, so a key that comes back shows as Key set.
  useEffect(() => {
    if (!hasKey) setEditing(false)
  }, [hasKey])

  const save = async (e: FormEvent) => {
    e.preventDefault()
    const typed = key.trim()
    if (!typed) return
    if (await run(() => saveKey(typed))) closeField()
  }
  const closeField = () => {
    setKey('')
    setEditing(false)
  }
  const onShow = (show: boolean) => {
    setBandError(null)
    setHidden(!show).catch((err: unknown) => setBandError(saveFailed(err)))
  }

  return (
    <div role="group" aria-label={OPENROUTER_NAME} className={styles.provider}>
      <BandHeader
        host="openrouter"
        name={OPENROUTER_NAME}
        note={
          <Text variant="body-sm" tone="tertiary">
            {keySourceLine(status)}
          </Text>
        }
        shown={shown}
        onShow={onShow}
      />
      {bandError && <SettingsError error={bandError} />}
      {shown && status?.source && <Spend status={status} />}
      {shown && (
        <div className={styles.lines}>
          <div className={styles.line}>
            <Text variant="body-sm" tone="tertiary">
              Key
            </Text>
            {hasKey && !editing ? (
              <div className={styles.keyForm}>
                <Text variant="body-sm">Key set</Text>
                <Button hierarchy="link" aria-label={`Edit the ${OPENROUTER_NAME} key`} disabled={busy} onClick={() => setEditing(true)}>
                  Edit
                </Button>
                {status?.source === 'keychain' && (
                  <Button hierarchy="link" aria-label={`Remove the saved ${OPENROUTER_NAME} key`} disabled={busy} onClick={() => void run(removeKey)}>
                    Remove
                  </Button>
                )}
              </div>
            ) : (
              <>
                <form className={styles.keyForm} onSubmit={(e) => void save(e)}>
                  <Input
                    type="password"
                    className={styles.keyField}
                    aria-label={`${OPENROUTER_NAME} key`}
                    placeholder="sk-or-..."
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus={editing}
                    value={key}
                    disabled={busy}
                    onChange={(e) => setKey(e.target.value)}
                  />
                  <Button type="submit" hierarchy="secondary" disabled={busy || !key.trim()}>
                    Save
                  </Button>
                  {hasKey && (
                    <Button hierarchy="link" disabled={busy} onClick={closeField}>
                      Cancel
                    </Button>
                  )}
                </form>
                <ExternalLink label="Get a key" onClick={() => openExternal(OPENROUTER_KEYS_URL)} />
              </>
            )}
          </div>
          {error && <SettingsError error={error} />}
          <div className={styles.line}>
            <Text variant="body-sm" tone="tertiary">
              Routing
            </Text>
            <ExternalLink label="Cost tier and allowed models" onClick={() => openExternal(OPENROUTER_ROUTING_URL)} />
          </div>
          {foundMissing(raw, 'codex') ? (
            <Text variant="body-sm" tone="tertiary" role="status">
              {OPENROUTER_NEEDS_CODEX}
            </Text>
          ) : (
            <ModelsSettings route="openrouter" />
          )}
        </div>
      )}
    </div>
  )
}

/** A link out to OpenRouter's site. */
function ExternalLink({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <Button hierarchy="link" className={styles.lineLink} endIcon={<ArrowUpRight />} onClick={onClick}>
      {label}
    </Button>
  )
}

/**
 * The key's spend as OpenRouter last reported it, one line per window and what is left of its limit when it has one; or
 * why the last read failed; or that it has not been read yet.
 */
function Spend({ status }: { status: OpenRouterStatus }) {
  const { usage, error } = status
  if (!usage)
    return (
      <Text variant="body-sm" tone={error ? 'system-warning' : 'tertiary'} className={styles.usageNote}>
        {error ?? 'Spend not read yet'}
      </Text>
    )
  const lines: [string, string][] = [
    ['Today', formatUsd(usage.daily)],
    ['This week', formatUsd(usage.weekly)],
    ['This month', formatUsd(usage.monthly)],
    ...(usage.limit !== null && usage.remaining !== null ? [['Limit', `${formatUsd(usage.remaining)} of ${formatUsd(usage.limit)} left`] as [string, string]] : []),
  ]
  return (
    <div className={styles.usage}>
      {lines.map(([label, amount]) => (
        <UsageLine key={label} label={label} amount={amount} />
      ))}
      {error && (
        <Text variant="body-sm" tone="system-warning" className={styles.usageFailed}>
          {failedLine(error)}
        </Text>
      )}
    </div>
  )
}
