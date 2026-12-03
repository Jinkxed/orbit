import { Button, InputControlItem, RadioGroup, Text } from '@orbit/design-system'
import { ArrowUpRight } from 'lucide-react'
import { useContext, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { installedAgents } from '../../shared/agents'
import type { AgentPresence, SetupAsking } from '../../shared/agents'
import { errorMessage } from '../../shared/errors'
import { PROVIDERS } from '../../shared/types'
import type { Provider } from '../../shared/types'
import { OpenExternal } from '../openExternal'
import { SettingsError } from '../HousekeepingPicker'
import { PROVIDER_NAME } from '../providerNames'
import { useAgents } from '../state/useAgents'
import { saveFailed } from '../state/useSettingsChoice'
import styles from './SetupPage.module.css'

/** What each agent is, as installed, and where to get it. */
const AGENT: Record<Provider, { what: string; install: string }> = {
  claude: { what: 'Claude Code', install: 'https://claude.com/claude-code' },
  codex: { what: 'Codex, in the ChatGPT app', install: 'https://openai.com/chatgpt/download' },
  gemini: { what: 'Antigravity', install: 'https://antigravity.google/download' },
}

/**
 * The first-run page, over the content area before the board. Choose: the installed agents as radios (the first one
 * picked to begin), the others dimmed with Install; Continue stores the pick as the preferred agent and the board
 * opens. None: every agent with Install. Both offer Check again, which runs detection again.
 */
export function SetupPage({ state }: { state: SetupAsking }) {
  return (
    <div className={styles.page}>
      <div className={styles.panel}>
        <Text variant="heading-h3" as="h1">
          Welcome to Orbit
        </Text>
        {state.kind === 'choose' ? <Choose installed={state.installed} stale={state.stale} /> : <NoneFound />}
      </div>
    </div>
  )
}

function Choose({ installed, stale }: { installed: Provider[]; stale: Provider | null }) {
  const { detected, setPreferred } = useAgents()
  const [picked, setPicked] = useState<Provider>(installed[0]!)
  // A Check again can change the list under the pick: one no longer installed falls back to the first.
  const choice = installed.includes(picked) ? picked : installed[0]!
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const others = PROVIDERS.filter((p) => !installed.includes(p))

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await setPreferred(choice)
    } catch (err) {
      setError(saveFailed(err))
      setSaving(false)
    }
  }

  return (
    <>
      <Text variant="body-sm" tone="secondary" className={styles.lede}>
        Which agent should Orbit use by default? New sessions, housekeeping and For You start on it. You can change each
        of them later in Settings.
      </Text>
      {stale && (
        <Text variant="body-sm" tone="secondary">
          {PROVIDER_NAME[stale]}, your default agent, is no longer installed.
        </Text>
      )}
      <div className={styles.list}>
        <RadioGroup aria-label="Default agent" className={styles.radios}>
          {installed.map((p, i) => (
            <InputControlItem
              key={p}
              variant="radio"
              className={styles.choice}
              style={rise(i)}
              aria-label={PROVIDER_NAME[p]}
              aria-description={AGENT[p].what}
              label={<Name provider={p} />}
              state={p === choice ? 'selected' : 'enabled'}
              onToggle={() => setPicked(p)}
            />
          ))}
        </RadioGroup>
        {others.map((p, i) => (
          <AgentRow key={p} provider={p} presence={detected?.[p] ?? 'unknown'} indent index={installed.length + i} />
        ))}
      </div>
      <CheckAgain before={installed} nothingNew="No other agents found.">
        <Button hierarchy="primary" size="sm" disabled={saving} onClick={() => void save()}>
          Continue
        </Button>
      </CheckAgain>
      {error && <SettingsError error={error} />}
    </>
  )
}

function NoneFound() {
  return (
    <>
      <Text variant="body-sm" tone="secondary" className={styles.lede}>
        Orbit runs sessions on Claude, ChatGPT or Gemini, and needs at least one of them installed on this Mac. Install one,
        sign in to it, then check again.
      </Text>
      <div className={styles.list}>
        {PROVIDERS.map((p, i) => (
          <AgentRow key={p} provider={p} presence="missing" index={i} />
        ))}
      </div>
      <CheckAgain before={[]} nothingNew="Still none found." />
    </>
  )
}

/**
 * The page's action row: `children` (Continue), then Check again, which runs detection again so an agent installed
 * from its Install link turns up without a restart. A check that finds no agent installed beyond `before` says
 * `nothingNew` (one gone and another found is something new); one that finds something changes the page (a new radio,
 * or the board); a failed one says why. With every agent already in `before` there is nothing left to find: only
 * `children`.
 */
function CheckAgain({ children, before, nothingNew }: { children?: ReactNode; before: Provider[]; nothingNew: string }) {
  const unfound = PROVIDERS.some((p) => !before.includes(p))
  const { refresh } = useAgents()
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const check = async () => {
    setChecking(true)
    setResult(null)
    setError(null)
    try {
      const found = installedAgents(await refresh())
      setResult(found.some((p) => !before.includes(p)) ? null : nothingNew)
    } catch (err) {
      setError(`Could not check: ${errorMessage(err)}`)
    } finally {
      setChecking(false)
    }
  }

  return (
    <>
      <div className={styles.actions}>
        {children}
        {unfound && (
          <Button hierarchy="secondary" size="sm" disabled={checking} onClick={() => void check()}>
            {checking ? 'Checking' : 'Check again'}
          </Button>
        )}
        {result && (
          <Text variant="body-sm" tone="tertiary" role="status">
            {result}
          </Text>
        )}
      </div>
      {error && <SettingsError error={error} />}
    </>
  )
}

/** An agent's name over what it is. */
function Name({ provider, dimmed = false }: { provider: Provider; dimmed?: boolean }) {
  return (
    <span className={styles.name}>
      <Text as="span" variant="body-emphasis-sm" tone={dimmed ? 'tertiary' : 'primary'}>
        {PROVIDER_NAME[provider]}
      </Text>
      <Text as="span" variant="body-sm" tone="tertiary">
        {AGENT[provider].what}
      </Text>
    </span>
  )
}

/**
 * An agent that cannot be picked: dimmed, with Install when it is missing, or a note when its lookup failed. Indented
 * under radios so the names line up.
 */
function AgentRow({ provider, presence, indent = false, index }: { provider: Provider; presence: AgentPresence; indent?: boolean; index: number }) {
  const open = useContext(OpenExternal)
  const name = PROVIDER_NAME[provider]
  return (
    <div className={styles.row} data-indent={indent || undefined} style={rise(index)}>
      <Name provider={provider} dimmed />
      {presence === 'missing' ? (
        <Button hierarchy="link" size="xs" endIcon={<ArrowUpRight />} aria-label={`Install ${name}`} onClick={() => open(AGENT[provider].install)}>
          Install
        </Button>
      ) : (
        <Text variant="body-sm" tone="tertiary">
          Could not check
        </Text>
      )}
    </div>
  )
}

/** Each row rises in a beat after the one above it. */
const rise = (index: number): CSSProperties => ({ '--rise-index': index }) as CSSProperties
