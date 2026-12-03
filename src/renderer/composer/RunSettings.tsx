import { Button, Dropdown, HoverTooltip, Text, useDropdown } from '@orbit/design-system'
import { Zap } from 'lucide-react'
import { useState } from 'react'
import { errorMessage } from '../../shared/errors'
import { effortChangeable, effortLabel, effortsFor, fastUnavailable, findModel, modelLabel, supportsFast } from '../../shared/models'
import type { Run } from '../../shared/types'
import dialogStyles from '../dialog.module.css'
import { MenuList } from '../MenuList'
import { useClaudeVersion } from './claudeVersion'
import composer from './SessionComposer.module.css'
import styles from './RunSettings.module.css'

/** A running session's model, effort and speed, and how to change the last two (an Orbit run on a catalog model). */
export interface RunAgent {
  model: string
  fast: boolean
  effort: string | null
  onFast(fast: boolean): Promise<unknown>
  onEffort(effort: string): Promise<unknown>
}

/**
 * The run's effort and speed controls, bound to the run, or undefined when neither can change (effortChangeable: an
 * outside session's, or a model outside the catalog): its model then shows as is.
 */
export const runAgent = (
  run: Run | null | undefined,
  setFast: (runId: string, fast: boolean) => Promise<unknown>,
  setEffort: (runId: string, effort: string) => Promise<unknown>,
): RunAgent | undefined =>
  run && effortChangeable(run)
    ? { model: run.model, fast: run.fast, effort: run.effort, onFast: (f) => setFast(run.id, f), onEffort: (e) => setEffort(run.id, e) }
    : undefined

/** What the Fast toggle's tooltip says: what fast mode does, or which Claude Code it needs on this Mac. */
function fastHint(fast: boolean, blocked: { needs: string; has: string } | null): string {
  const needs = blocked && `Fast mode needs Claude Code ${blocked.needs} or later; this Mac has ${blocked.has}`
  if (needs) return fast ? `${needs}. Turn it off to run at standard speed` : needs
  return fast ? 'Fast mode on, from the next turn' : 'Fast mode: faster replies at a higher cost, from the next turn'
}

/**
 * A running session's model, which is fixed, and beside it what is not: its effort, a menu of the model's levels
 * (effortsFor), and on a model that offers fast mode its speed, a round bolt toggle like the composer's voice button,
 * pressed while the run is fast (when this Mac's Claude Code is too old for it, turning it on is greyed with why, and
 * turning it off never is). Both apply from the next turn. Every change goes to main, which applies a run's effort
 * changes one at a time in the order picked (and skips one already in force), so a pick made while another is on its
 * way is never dropped. Only the latest change's failure is said beside them, and a send is never refused for one. The
 * thread view's reply box and a goal's composer, continuing a run, both show it.
 */
export function RunSettings({ agent, disabled }: { agent: RunAgent; disabled?: boolean }) {
  const { model, fast, effort, onFast, onEffort } = agent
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
  const needs = fastUnavailable(model, version)
  const blocked = needs ? { needs, has: version! } : null
  return (
    <>
      <Text variant="body-sm" tone="tertiary" as="span" className={composer.fact}>
        {modelLabel(model)}
      </Text>
      <EffortPicker model={model} effort={effort} disabled={disabled} onPick={(e) => run(() => onEffort(e))} />
      {supportsFast(model) && (
        <span
          className={styles.slot}
          // A model that needs a recent Claude Code reads it again as the toggle is reached for (on the slot: a disabled
          // button may get no pointer events), so an update shows without a restart.
          onPointerEnter={findModel(model)?.fastSince ? refresh : undefined}
        >
          <HoverTooltip content={fastHint(fast, blocked)} focusable={false}>
            <Button
              hierarchy="ghost"
              size="sm"
              iconOnly
              startIcon={<Zap />}
              aria-label="Fast mode"
              aria-pressed={fast}
              aria-description={fastHint(fast, blocked)}
              className={`${composer.round} ${styles.toggle}`}
              disabled={disabled || (blocked !== null && !fast)}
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

/** The run's effort: the trigger names it ("Default effort" when Orbit names none), the menu lists the model's levels. */
function EffortPicker({ model, effort, disabled, onPick }: { model: string; effort: string | null; disabled?: boolean; onPick(effort: string): void }) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const shown = effort ? effortLabel(effort) : 'Default effort'
  return (
    <div ref={rootRef} className={dialogStyles.menuRoot}>
      <Dropdown
        ref={triggerRef}
        hierarchy="ghost"
        size="sm"
        label={shown}
        aria-label={`Effort: ${shown}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      />
      {open && (
        <MenuList
          label="Effort"
          items={effortsFor(model).map((level) => ({ label: effortLabel(level), selected: level === effort, onSelect: () => onPick(level) }))}
          onClose={close}
          className={composer.menu}
        />
      )}
    </div>
  )
}
