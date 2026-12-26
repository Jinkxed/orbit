import { Button, Dropdown, HoverTooltip, HStack, Icon, Text, useDropdown, useHoverTooltip, useRefs, type DropdownHierarchy, type DropdownSize } from '@orbit/design-system'
import { CircleHelp, Gauge, Zap } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { foundMissing, isHiddenProvider } from '../../shared/agents'
import { errorMessage } from '../../shared/errors'
import { controllable, effortLabel, effortsFor, fastUnavailable, findModel, listedRunModels, supportsFast } from '../../shared/models'
import type { OrbitBridge, Provider, Run } from '../../shared/types'
import dialogStyles from '../dialog.module.css'
import { MenuList, type MenuItem } from '../MenuList'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'
import { useClaudeVersion } from './claudeVersion'
import { pickerModelLabel } from './send'
import pickerStyles from './Composer.module.css'
import composer from './SessionComposer.module.css'
import styles from './RunSettings.module.css'

/**
 * A running session's model, effort and speed, how to change each (a run Orbit drives on a catalog model), and the models it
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
 * Show the model as plain text until Orbit controls the run. The picker lists the run's own model and the
 * models on the same provider and route (switchableModels) that are visible in Settings.
 */
export function runAgent(run: Run | null | undefined, changes: RunSettingChanges, shown: Record<string, boolean> = {}): RunAgent | undefined {
  if (!run || !controllable(run)) return undefined
  const { provider } = run
  return {
    provider,
    model: run.model,
    fast: run.fast,
    effort: run.effort,
    models: listedRunModels(run, shown).map(m => m.id),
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
      <EffortPicker compact model={model} provider={provider} effort={effort} disabled={disabled} onPick={(e) => run(() => onEffort(e))} />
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
        {pickerModelLabel(model, provider)}
      </Text>
    )
  }
  const missing = provider !== undefined && foundMissing(detected, provider)
  const selected = findModel(model, provider)?.id ?? model
  const items = listed.map((id) => ({
    label: pickerModelLabel(id, provider),
    selected: id === selected,
    ...(missing ? { disabled: true, tooltip: 'Not installed' } : {}),
    onSelect: () => onPick(id),
  }))
  return <RunMenu name="Model" shown={pickerModelLabel(model, provider)} items={items} disabled={disabled} />
}

/**
 * The composer shows effort as bars, Settings and shift rows use its name. The menu lists only the levels
 * the model offers. A model without levels gets no picker.
 */
export function EffortPicker({
  model,
  provider,
  effort,
  compact,
  disabled,
  look,
  onPick,
}: {
  model: string
  provider?: Provider | undefined
  effort: string | null
  compact?: boolean
  disabled?: boolean
  /** The trigger's look; a prompt box's ghost by default (Settings passes its rows' own). */
  look?: DropdownLook
  onPick(effort: string): void
}) {
  const levels = effortsFor(model, provider)
  if (levels.length === 0) return null
  const icon = (level: string | null) => compact && <EffortIcon levels={levels} level={level} />
  const items = levels.map((level) => ({
    label: effortLabel(level),
    content: compact ? <SettingLabel icon={icon(level)}>{effortLabel(level)}</SettingLabel> : undefined,
    selected: level === effort,
    onSelect: () => onPick(level),
  }))
  return (
    <RunMenu
      name="Effort"
      shown={effort ? effortLabel(effort) : 'Default effort'}
      icon={icon(effort)}
      items={items}
      disabled={disabled}
      look={look}
    />
  )
}

/** One bar per available level, lowest first as reported by the model. A gauge stands for the CLI default. */
function EffortIcon({ levels, level }: { levels: readonly string[]; level: string | null }) {
  if (level === null) return <Gauge />
  const index = levels.indexOf(level)
  // A saved run can outlive a level that its model used to offer.
  if (index < 0) return <CircleHelp />
  const step = 18 / levels.length
  return (
    <svg viewBox="0 0 18 18" fill="currentColor">
      {levels.map((name, i) => {
        const height = 4 + (10 * i) / Math.max(1, levels.length - 1)
        return <rect key={name} x={step * (i + 1 / 6)} y={16 - height} width={step * 2 / 3} height={height} rx="1" opacity={i <= index ? 1 : 0.25} />
      })}
    </svg>
  )
}

/** Pair each compact trigger with the same symbol in its menu. */
export function SettingLabel({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <HStack as="span" gap="gap-md" align="center">
      <Icon icon={icon} size="sm" />
      {children}
    </HStack>
  )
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
  icon,
  description,
  footer,
  menuClassName = composer.menu,
  items,
  disabled,
  look = PROMPT_BOX_LOOK,
}: {
  name: string
  shown: string
  icon?: ReactNode
  description?: string | undefined
  footer?: ReactNode
  menuClassName?: string
  items: MenuItem[]
  disabled?: boolean
  look?: DropdownLook
}) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const label = `${name}: ${shown}`
  const hint = description ? `${label}. ${description}` : label
  const tip = useHoverTooltip<HTMLButtonElement>(icon && !open ? hint : null, { describes: false })
  // The wrapper gets pointer events even while the button is disabled. Keyboard focus belongs to the button.
  const { onMouseEnter, onMouseLeave, ...focus } = tip.trigger
  const iconRef = useRefs(triggerRef, focus.ref)
  const trigger = {
    hierarchy: look.hierarchy,
    size: look.size,
    'aria-label': label,
    'aria-haspopup': 'menu' as const,
    'aria-expanded': open,
    disabled,
    onClick: () => setOpen(!open),
  }
  return (
    <div
      ref={rootRef}
      className={dialogStyles.menuRoot}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {icon ? (
        <Button {...trigger} {...focus} ref={iconRef} iconOnly startIcon={icon} aria-description={description} />
      ) : (
        <Dropdown {...trigger} ref={triggerRef} label={shown} />
      )}
      {tip.tooltip}
      {open && (
        <MenuList
          label={name}
          items={items}
          onClose={close}
          className={menuClassName}
          disabledClassName={pickerStyles.missingOption}
          footer={footer}
        />
      )}
    </div>
  )
}
