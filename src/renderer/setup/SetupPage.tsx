import { Button, DropdownSelect, HStack, InputControlItem, RadioGroup, Text } from '@orbit/design-system'
import { Check, CircleCheck } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import orbitIcon from '../../../build/AppIcon.icon/Assets/Vortex.svg'
import { HOST_COLOR, HostMark } from '../board/brands'
import { effectiveHidden, installedAgents, ONBOARDING_PENDING_KEY } from '../../shared/agents'
import type { AgentDefault, AgentPresence, SetupAsking } from '../../shared/agents'
import { DELEGATION_KEY, parseDelegation } from '../../shared/delegation'
import { errorMessage } from '../../shared/errors'
import { choiceForModel, listedModels, modelKey, startingChoice } from '../../shared/models'
import { CLI_PROVIDERS } from '../../shared/types'
import type { AgentChoice, CliProvider, OrbitBridge } from '../../shared/types'
import { AgentStatus } from '../AgentActions'
import { EffortPicker } from '../composer/RunSettings'
import { SETTINGS_LOOK } from '../settings/DefaultModelPicker'
import { SettingsError } from '../settings/HousekeepingPicker'
import type { NavigationPreferences } from '../settings/NavigationSettings'
import { SettingRow } from '../settings/SettingRow'
import { DefaultsStep } from './DefaultsStep'
import { ScheduleStep } from './ScheduleStep'
import { WorkspaceStep } from './WorkspaceStep'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { SetupAgents, useAgents } from '../state/useAgents'
import { useDot } from '../state/useDot'
import { useModels } from '../state/useModels'
import { saveFailed } from '../state/useSettingsChoice'
import styles from './SetupPage.module.css'

/** What each agent is, as installed. */
const AGENT_WHAT: Record<CliProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex, in the ChatGPT app',
  gemini: 'Antigravity',
  copilot: 'GitHub Copilot CLI',
}

const STEP_TITLE = {
  agent: 'Your agents',
  defaults: 'How Orbit works',
  schedule: 'Your schedule',
  workspace: 'Your workspace',
}
const STEPS = ['agent', 'defaults', 'schedule', 'workspace'] as const
const STEP_LABEL = { agent: 'Agents', defaults: 'Behavior', schedule: 'Schedule', workspace: 'Workspace' }
type SetupStep = (typeof STEPS)[number]

function StepTitle({ step, installed = false }: { step: SetupStep; installed?: boolean }) {
  const { onboarded } = useAgents()
  const title = useRef<HTMLHeadingElement>(null)
  useEffect(() => title.current?.focus(), [step])
  return (
    <header className={styles.header}>
      <div className={styles.progress}>
        <img src={orbitIcon} width="60" height="60" alt="" />
        {!onboarded && (
          <ol aria-label="Setup progress">
            {STEPS.map((key, i) => (
              <li key={key} aria-current={key === step ? 'step' : undefined}>
                <span>{i < STEPS.indexOf(step) ? <Check size={13} /> : i + 1}</span>
                {STEP_LABEL[key]}
              </li>
            ))}
          </ol>
        )}
      </div>
      <div className={styles.heading}>
        <Text ref={title} variant="heading-h2" as="h1" tabIndex={-1}>
          {onboarded ? 'Welcome to Orbit' : STEP_TITLE[step]}
        </Text>
        {installed && !onboarded && (
          <Text variant="body-emphasis-sm" tone="system-success" role="status">
            <CircleCheck size={16} aria-hidden /> Orbit installed
          </Text>
        )}
      </div>
    </header>
  )
}

interface SetupProps {
  inApplications: boolean
  settings: OrbitBridge['settings']
  saveSchedule: OrbitBridge['shifts']['saveSchedule']
  approvalHook?: OrbitBridge['approvalHook']
  navigation: NavigationPreferences
}

export function SetupPage({ state, ...props }: SetupProps & { state: SetupAsking }) {
  return (
    <div className={styles.page}>
      <div className={styles.panel}>
        {state.kind === 'choose' ? (
          <Choose state={state} {...props} />
        ) : (
          <>
            <StepTitle step="agent" installed={props.inApplications} />
            <NoneFound />
          </>
        )}
      </div>
    </div>
  )
}

function Choose({ state, settings, saveSchedule, approvalHook, navigation, inApplications }: SetupProps & { state: Extract<SetupAsking, { kind: 'choose' }> }) {
  const { raw, finishSetup, onboarded, preferred, saved, storedHidden, hidden: savedHidden } = useAgents()
  const { shown } = useModels()
  // First run can re-enable hidden agents. Recovery only replaces the default.
  const installed = raw && !onboarded ? installedAgents(raw) : state.installed
  const [excluded, setExcluded] = useState(storedHidden)
  const hidden = effectiveHidden(raw, excluded)
  const selected = onboarded ? installed : installed.filter((p) => !hidden.includes(p))
  const [picked, setPicked] = useState(preferred)
  const choice = selected.includes(picked) ? picked : selected[0]!
  const [modelPicks, setModelPicks] = useState<Partial<Record<CliProvider, AgentDefault>>>({})
  const pickedModel = modelPicks[choice]
  const model = startingChoice(choice, pickedModel ?? saved)
  const pickModel = (next: AgentChoice) => setModelPicks((picks) => ({ ...picks, [choice]: modelDefault(next) }))
  const toggle = (p: CliProvider) => {
    if (choice === p) {
      const replacement = selected.find((other) => other !== p)
      if (!replacement) return
      setPicked(replacement)
    }
    setExcluded(selected.includes(p) ? [...hidden, p] : hidden.filter((other) => other !== p))
  }
  const [progress, setProgress] = useState<{ agent: CliProvider; step: Exclude<SetupStep, 'agent'> } | null>(null)
  const step = progress?.agent === choice ? progress.step : 'agent'
  useEffect(() => {
    if (progress && progress.agent !== choice) setProgress(null)
  }, [progress, choice])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const others = CLI_PROVIDERS.filter((p) => raw?.[p] !== 'installed')
  // Only the default agent triggers the ChatGPT dot question.
  const { setEnabled: setDot } = useDot()
  const [hasDot, setHasDot] = useState<boolean | null>(null)
  const asksDot = choice === 'codex'

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      // Write the dot and model before finishSetup closes the page.
      if (asksDot && hasDot !== null) await setDot(hasDot)
      await finishSetup(choice, onboarded ? undefined : hidden, !onboarded && pickedModel ? modelDefault(model) : undefined)
    } catch (err) {
      setError(saveFailed(err))
      setSaving(false)
    }
  }

  const continueFromAgent = async () => {
    if (onboarded) return save()
    setSaving(true)
    setError(null)
    try {
      // Tasks waits for the selected provider and mode to be confirmed before processing queued turns.
      await settings.set(ONBOARDING_PENDING_KEY, '1')
      // Older installations without a saved strategy keep their existing defaults.
      if (await settings.get(DELEGATION_KEY) === null) {
        await settings.set(DELEGATION_KEY, JSON.stringify({ ...parseDelegation(null), crossProvider: false }))
      }
      setProgress({ agent: choice, step: 'defaults' })
    } catch (err) {
      setError(saveFailed(err))
    } finally {
      setSaving(false)
    }
  }

  if (step === 'defaults') {
    return (
      <>
        <StepTitle step={step} />
        <SetupAgents preferred={choice} hidden={hidden}>
          <DefaultsStep
            settings={settings}
            approvalHook={approvalHook}
            onContinue={() => setProgress({ agent: choice, step: 'schedule' })}
            onBack={() => setProgress(null)}
          />
        </SetupAgents>
      </>
    )
  }
  if (step === 'schedule') {
    // A background recheck can send setup back to Agents while the schedule is saving.
    return (
      <>
        <StepTitle step={step} />
        <ScheduleStep
          saveSchedule={saveSchedule}
          settings={settings}
          saving={saving}
          onSaving={setSaving}
          onContinue={() => setProgress((current) => current === progress ? { agent: choice, step: 'workspace' } : current)}
          onBack={() => setProgress({ agent: choice, step: 'defaults' })}
        />
      </>
    )
  }
  if (step === 'workspace') {
    return (
      <>
        <StepTitle step={step} />
        <WorkspaceStep
          settings={settings}
          navigation={navigation}
          saving={saving}
          error={error}
          onContinue={() => void save()}
          onBack={() => setProgress({ agent: choice, step: 'schedule' })}
        />
      </>
    )
  }

  return (
    <>
      <StepTitle step="agent" installed={inApplications} />
      <Text variant="body-sm" tone="secondary" className={styles.lede}>
        {onboarded
          ? 'Choose a default agent for new sessions.'
          : 'Choose the agents you want to use. You can change these later in Settings › Providers.'}
      </Text>
      {state.stale && (
        <Text variant="body-sm" tone="secondary">
          {PROVIDER_NAME[state.stale]}, your default agent, is {savedHidden.includes(state.stale) ? 'hidden' : 'no longer installed'}.
        </Text>
      )}
      <div className={styles.list} role="group" aria-label="Agents">
        {installed.map((p) => (
          <AgentRow key={p} provider={p} presence="installed" checked={selected.includes(p)}
            locked={saving || (selected.length === 1 && choice === p)} onToggle={onboarded ? undefined : () => toggle(p)} />
        ))}
        {others.map((p) => <AgentRow key={p} provider={p} presence={raw?.[p] ?? 'unknown'} />)}
      </div>
      <div className={styles.question}>
        <Text variant="body-emphasis-sm" tone="primary">Default agent for new sessions</Text>
        <RadioGroup aria-label="Default agent" className={styles.radios}>
          {selected.map((p) => (
            <InputControlItem key={p} aria-label={PROVIDER_NAME[p]} label={PROVIDER_NAME[p]}
              state={p === choice ? 'selected' : 'enabled'} disabled={saving} onToggle={() => setPicked(p)} />
          ))}
        </RadioGroup>
      </div>
      {!onboarded && (
        <div className={styles.model}>
          <SettingRow label="Default model and effort" hint="Optional. These choices apply to new sessions with your default agent.">
            <HStack gap="gap-sm" align="center" wrap>
              <DropdownSelect
                name="Model"
                options={listedModels(choice, shown, model.model).map(({ id, label }) => ({ value: id, label }))}
                value={model.model}
                onValueChange={(id) => {
                  if (id !== model.model) pickModel(choiceForModel(id, model.fast, model, choice))
                }}
                disabled={saving}
                hierarchy="secondary"
              />
              <EffortPicker model={model.model} provider={choice} effort={model.effort} look={SETTINGS_LOOK}
                disabled={saving} onPick={(effort) => { if (effort !== model.effort) pickModel({ ...model, effort }) }} />
            </HStack>
          </SettingRow>
        </div>
      )}
      {asksDot && <DotQuestion answer={hasDot} onAnswer={setHasDot} />}
      <CheckAgain before={installed} nothingNew="No other agents found.">
        <Button
          hierarchy="primary"
          size="sm"
          disabled={saving || (asksDot && hasDot === null)}
          onClick={() => void continueFromAgent()}
        >
          Continue
        </Button>
      </CheckAgain>
      {error && <SettingsError error={error} />}
    </>
  )
}

function modelDefault({ model, provider, effort, fast }: AgentChoice): AgentDefault {
  return { model: modelKey(model, provider), effort, fast }
}

/** The question picking ChatGPT asks: Yes turns the dot on (dot.enabled 'on'), No turns it off. */
export const DOT_QUESTION = 'Do you already have a ChatGPT dot?'

/** Yes and No under DOT_QUESTION, as radios like the agents'; neither is picked until Chad answers. */
function DotQuestion({ answer, onAnswer }: { answer: boolean | null; onAnswer(has: boolean): void }) {
  const options = [
    { has: true, label: 'Yes' },
    { has: false, label: 'No' },
  ]
  return (
    <div className={styles.question}>
      <Text variant="body-sm" tone="secondary">
        {DOT_QUESTION}
      </Text>
      <RadioGroup aria-label={DOT_QUESTION} className={styles.radios}>
        {options.map(({ has, label }) => (
          <InputControlItem key={label} aria-label={label} label={label}
            state={answer === has ? 'selected' : 'enabled'} onToggle={() => onAnswer(has)} />
        ))}
      </RadioGroup>
    </div>
  )
}

function NoneFound() {
  return (
    <>
      <Text variant="body-sm" tone="secondary" className={styles.lede}>
        Orbit runs sessions on Claude, ChatGPT, Gemini or Copilot, and needs at least one of them on this Mac. Install one here,
        or install it yourself and check again.
      </Text>
      <div className={styles.list}>
        {CLI_PROVIDERS.map((p) => (
          <AgentRow key={p} provider={p} presence="missing" />
        ))}
      </div>
      <CheckAgain before={[]} nothingNew="Still none found." />
    </>
  )
}

/** Detect installs made outside Orbit. Report a check that found no additional agents. */
function CheckAgain({ children, before, nothingNew }: { children?: ReactNode; before: CliProvider[]; nothingNew: string }) {
  const unfound = CLI_PROVIDERS.some((p) => !before.includes(p))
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
        {children}
      </div>
      {error && <SettingsError error={error} />}
    </>
  )
}

function AgentRow({ provider, presence, checked, locked, onToggle }: {
  provider: CliProvider
  presence: AgentPresence
  checked?: boolean
  locked?: boolean
  onToggle?(): void
}) {
  const fallback = presence === 'installed' ? 'Found' : presence === 'missing' ? 'Not found' : 'Could not check'
  const label = (
    <span className={styles.identity} style={{ color: HOST_COLOR[provider] }}>
      <HostMark provider={provider} size={24} />
      <span>
        <Text as="span" variant="body-emphasis-md" tone="primary">{PROVIDER_NAME[provider]}</Text>
        <Text as="span" variant="body-sm" tone="secondary">{AGENT_WHAT[provider]}</Text>
      </span>
    </span>
  )
  return (
    <div className={styles.agent}>
      <AgentStatus provider={provider} presence={presence} fallback={fallback} noteClassName={styles.failure}>
        {(status) => (
          <div className={styles.row}>
            {onToggle ? (
              <InputControlItem variant="checkbox" className={styles.choice}
                aria-label={PROVIDER_NAME[provider]} aria-description={AGENT_WHAT[provider]}
                label={label} state={checked ? 'selected' : 'enabled'} disabled={locked} onToggle={onToggle} />
            ) : label}
            <span className={styles.status}>{status}</span>
          </div>
        )}
      </AgentStatus>
    </div>
  )
}
