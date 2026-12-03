import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { Zap } from 'lucide-react'
import { fastUnavailable, findModel, modelLabel, speedChangeable } from '../../shared/models'
import type { Run } from '../../shared/types'
import { useAction } from '../state/useAction'
import { useClaudeVersion } from './claudeVersion'
import composer from './SessionComposer.module.css'
import styles from './SpeedToggle.module.css'

/** A running session's speed, and how to change it (an Orbit run on a model with fast mode). */
export interface RunSpeed {
  fast: boolean
  onChange(fast: boolean): Promise<unknown>
}

/** The run's speed control, or undefined when its speed cannot change (speedChangeable): its model then shows as is. */
export const runSpeed = (run: Run | null | undefined, onChange: RunSpeed['onChange']): RunSpeed | undefined =>
  run && speedChangeable(run) ? { fast: run.fast, onChange } : undefined

/** What the toggle's tooltip says: what fast mode does, or which Claude Code it needs on this Mac. */
function hint(fast: boolean, blocked: { needs: string; has: string } | null): string {
  const needs = blocked && `Fast mode needs Claude Code ${blocked.needs} or later; this Mac has ${blocked.has}`
  if (needs) return fast ? `${needs}. Turn it off to run at standard speed` : needs
  return fast ? 'Fast mode on, from the next turn' : 'Fast mode: faster replies at a higher cost, from the next turn'
}

/**
 * A running session's model, which is fixed, and beside it a toggle for its speed, which is not: a round icon button
 * like the composer's voice button, pressed while the run is fast. When this Mac's Claude Code is too old for the
 * model, turning it on is greyed with why (turning it off never is). It has its own action, so a change and a send
 * never refuse each other, and a change that fails says why beside it. The thread view's reply box and a goal's
 * composer, continuing a run, both show it.
 */
export function SpeedToggle({ model, speed, disabled }: { model: string; speed: RunSpeed; disabled?: boolean }) {
  const { fast, onChange } = speed
  const { run, error } = useAction()
  const { version, refresh } = useClaudeVersion()
  const needs = fastUnavailable(model, version)
  const blocked = needs ? { needs, has: version! } : null
  return (
    <>
      <Text variant="body-sm" tone="tertiary" as="span" className={composer.fact}>
        {modelLabel(model)}
      </Text>
      <span
        className={styles.slot}
        // A model that needs a recent Claude Code reads it again as the toggle is reached for (on the slot: a disabled
        // button may get no pointer events), so an update shows without a restart.
        onPointerEnter={findModel(model)?.fastSince ? refresh : undefined}
      >
        <HoverTooltip content={hint(fast, blocked)} focusable={false}>
          <Button
            hierarchy="ghost"
            size="sm"
            iconOnly
            startIcon={<Zap />}
            aria-label="Fast mode"
            aria-pressed={fast}
            aria-description={hint(fast, blocked)}
            className={`${composer.round} ${styles.toggle}`}
            disabled={disabled || (blocked !== null && !fast)}
            onClick={() => void run(() => onChange(!fast))}
          />
        </HoverTooltip>
      </span>
      {error && (
        <Text variant="body-sm" tone="system-destructive" as="span" role="alert">
          {error}
        </Text>
      )}
    </>
  )
}
