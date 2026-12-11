import { Button, Dropdown, HoverTooltip, Text, useDropdown, type DropdownHierarchy, type DropdownSize } from '@orbit/design-system'
import { Zap } from 'lucide-react'
import { useState } from 'react'
import { foundMissing, isHiddenProvider } from '../../shared/agents'
import { errorMessage } from '../../shared/errors'
import { controllable, effortLabel, effortsFor, fastUnavailable, findModel, modelLabel, modelShown, supportsFast, switchableModels } from '../../shared/models'
import type { OrbitBridge, Provider, Run } from '../../shared/types'
import dialogStyles from '../dialog.module.css'
import { MenuList, type MenuItem } from '../MenuList'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'
import { useClaudeVersion } from './claudeVersion'
import pickerStyles from './Composer.module.css'
import composer from './SessionComposer.module.css'
import styles from './RunSettings.module.css'

/**
 * A running session's model, effort and speed, how to change each (an Orbit run on a catalog model), and the models it
 * can switch to (switchableModels: its provider's).
 */
export interface RunAgent {
  provider?: Provider
  model: string
  fast: boolean
  effort: string | null
  models: readonly string[]
  onFast(fast: boolean): Promise<unknown>
  onEffort(effort: string): Promise<unknown>
  onModel(model: string): Promise<unknown>
}

/** What changes a run's settings mid-session: the bridge's run calls. */
export type RunSettingChanges = Pick<OrbitBridge['runs'], 'setFast' | 'setEffort' | 'setModel'>

/**
 * The run's model, effort and speed controls, bound to the run, or undefined when none can change (controllable: an
 * outside session's, or a model outside the catalog): its model then shows as is. The models it offers to switch to are
 * those it may (switchableModels, which keeps a run on a routed model on its route) that Chad's checklist shows
 * (`shown`, useModels: modelShown), its own among them.
 */
export function runAgent(run: Run | null | undefined, changes: RunSettingChanges, shown: Record<string, boolean> = {}): RunAgent | undefined {
  if (!run || !controllable(run)) return undefined
  const { provider } = run
  const own = findModel(run.model, provider)
  const listed = (id: string) => {
    const model = findModel(id, provider)
    return model !== undefined && (model === own || modelShown(model, shown))
  }
  return {
    provider,
    model: run.model,
    fast: run.fast,
    effort: run.effort,
    models: switchableModels(run).filter(listed),
    onFast: (f) => changes.setFast(run.id, f),
    onEffort: (e) => changes.setEffort(run.id, e),
    onModel: (m) => changes.setModel(run.id, m),
  }
}

/**
 * What the Fast toggle's tooltip says: what fast mode does, which Claude Code it needs on this Mac, or that the model
 * no longer offers it (`offered` false).
 */
function fastHint(fast: boolean, blocked: { needs: string; has: string } | null, offered: boolean): string {
  const needs = blocked ? `Fast mode needs Claude Code ${blocked.needs} or later; this Mac has ${blocked.has}` : !offered && 'This model no longer offers fast mode'
  if (needs) return fast ? `${needs}. Turn it off to run at standard speed` : needs
  return fast ? 'Fast mode on, from the next turn' : 'Fast mode: faster replies at a higher cost, from the next turn'
}

/**
 * A running session's model, effort and speed, each changeable mid-session: its model, a menu of its provider's other
 * models (RunModelPicker: another provider's never, a session stays with its CLI), its effort, a menu of the model's
 * levels (effortsFor, left out on a model that takes none), and on a model that offers fast mode its speed, a round
 * bolt toggle like the composer's voice button, pressed while the run is fast (when this Mac's Claude Code is too old for
 * it, fastUnavailable, it shows whether or not that Claude Code lists fast mode on the model, turning it on greyed with
 * why, and turning it off never is; a fast run on a model the catalog no longer lists with fast mode shows it too, to turn
 * it off). All apply from the next turn; a model the run switches to moves its effort and
 * speed with it (main's choiceForModel: a level or Fast the new model lacks resets). Every change goes to main, which
 * applies a run's model and effort changes one at a time in the order picked (and skips one already in force), so a
 * pick made while another is on its way is never dropped. Only the latest change's failure is said beside them, and a
 * send is never refused for one. The thread view's reply box shows it. Its names, levels and speed follow the catalog
 * (useModels).
 */
export function RunSettings({ agent, disabled }: { agent: RunAgent; disabled?: boolean }) {
  useModels()
  const { model, fast, effort, models, onFast, onEffort, onModel } = agent
  const provider = agent.provider ?? findModel(model)?.provider
  const [error, setError] = useState<string | null>(null)
  const [latest] = useState(() => ({ id: 0 }))
  const run = (work: () => Promise<unknown>) => {
    const id = ++latest.id
    setError(null)
    work().catch((err: unknown) => {
      if (id === latest.id) setError(errorMessage(err))
    })
  }
  const { version, refresh } = useClaudeVersion()
  const needs = fastUnavailable(model, version, provider)
  const offersFast = supportsFast(model, provider)
  const blocked = needs ? { needs, has: version! } : null
  return (
    <>
      <RunModelPicker model={model} provider={provider} models={models} disabled={disabled} onPick={(m) => run(() => onModel(m))} />
      <EffortPicker model={model} provider={provider} effort={effort} disabled={disabled} onPick={(e) => run(() => onEffort(e))} />
      {(offersFast || blocked || fast) && (
        <span
          className={styles.slot}
          // A model that needs a recent Claude Code reads it again as the toggle is reached for (on the slot: a disabled
          // button may get no pointer events), so an update shows without a restart.
          onPointerEnter={findModel(model, provider)?.fastSince ? refresh : undefined}
        >
          <HoverTooltip content={fastHint(fast, blocked, offersFast)} focusable={false}>
            <Button
              hierarchy="ghost"
              size="sm"
              iconOnly
              startIcon={<Zap />}
              aria-label="Fast mode"
              aria-pressed={fast}
              aria-description={fastHint(fast, blocked, offersFast)}
              className={`${composer.round} ${styles.toggle}`}
              disabled={disabled || (!fast && (blocked !== null || !offersFast))}
              onClick={() => run(() => onFast(!fast))}
            />
          </HoverTooltip>
        </span>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" as="span" role="alert">
          {error}
        </Text>
      )}
    </>
  )
}

/**
 * The run's model: the trigger names it, the menu lists the models it can switch to (its provider's), as the new-session
 * picker decides them (ModelPicker): none of a hidden provider, and greyed while the provider's agent is not installed.
 * With nothing else to switch to (one model left, or its provider hidden), the model shows as plain text.
 */
function RunModelPicker({ model, provider, models, disabled, onPick }: { model: string; provider: Provider | undefined; models: readonly string[]; disabled?: boolean; onPick(model: string): void }) {
  const { detected, hidden } = useAgents()
  const listed = provider && !isHiddenProvider(hidden, provider) ? models : []
  if (listed.length < 2) {
    return (
      <Text variant="body-sm" tone="tertiary" as="span" className={composer.fact}>
        {modelLabel(model, provider)}
      </Text>
    )
  }
  const missing = provider !== undefined && foundMissing(detected, provider)
  const selected = findModel(model, provider)?.id ?? model
  const items = listed.map((id) => ({
    label: modelLabel(id, provider),
    selected: id === selected,
    ...(missing ? { disabled: true, tooltip: 'Not installed' } : {}),
    onSelect: () => onPick(id),
  }))
  return <RunMenu name="Model" shown={modelLabel(model, provider)} items={items} disabled={disabled} />
}

/**
 * The effort, a running session's or a new one's (the start box's, beside its ModelPicker): the trigger names it
 * ("Default effort" when Orbit names none), the menu lists the model's levels. Nothing on a model that takes none.
 */
export function EffortPicker({
  model,
  provider,
  effort,
  disabled,
  look,
  onPick,
}: {
  model: string
  provider?: Provider | undefined
  effort: string | null
  disabled?: boolean
  /** The trigger's look; a prompt box's ghost by default (Settings passes its rows' own). */
  look?: DropdownLook
  onPick(effort: string): void
}) {
  const levels = effortsFor(model, provider)
  if (levels.length === 0) return null
  const items = levels.map((level) => ({ label: effortLabel(level), selected: level === effort, onSelect: () => onPick(level) }))
  return <RunMenu name="Effort" shown={effort ? effortLabel(effort) : 'Default effort'} items={items} disabled={disabled} look={look} />
}

/** A trigger's hierarchy and size (Dropdown's); a prompt box's pickers are ghost, small. */
export interface DropdownLook {
  hierarchy: DropdownHierarchy
  size: DropdownSize
}
export const PROMPT_BOX_LOOK: DropdownLook = { hierarchy: 'ghost', size: 'sm' }

/** One of the run's settings as a dropdown named "`name`: `shown`" (ghost unless `look` says), opening a menu of its values. */
export function RunMenu({
  name,
  shown,
  items,
  disabled,
  look = PROMPT_BOX_LOOK,
  className,
}: {
  name: string
  shown: string
  items: MenuItem[]
  disabled?: boolean
  look?: DropdownLook
  /** On its root, around the trigger and the open list (shared.verbatimControl keeps names as written). */
  className?: string
}) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  return (
    <div ref={rootRef} className={className ? `${dialogStyles.menuRoot} ${className}` : dialogStyles.menuRoot}>
      <Dropdown
        ref={triggerRef}
        hierarchy={look.hierarchy}
        size={look.size}
        label={shown}
        aria-label={`${name}: ${shown}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      />
      {open && <MenuList label={name} items={items} onClose={close} className={composer.menu} disabledClassName={pickerStyles.missingOption} />}
    </div>
  )
}
