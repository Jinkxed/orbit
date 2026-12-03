import { Text } from '@orbit/design-system'
import { useCallback, useMemo } from 'react'
import { speedChangeable } from '../../shared/models'
import type { AgentChoice, Provider, Run } from '../../shared/types'
import { useAction } from '../state/useAction'
import { ModelPicker } from './ModelPicker'

/** A running session's speed, and how to change it (an Orbit run on a model with fast mode). */
export interface RunSpeed {
  fast: boolean
  onChange(fast: boolean): Promise<unknown>
}

/** The run's speed control, or undefined when its speed cannot change (speedChangeable): its model then shows as is. */
export const runSpeed = (run: Run | null | undefined, onChange: RunSpeed['onChange']): RunSpeed | undefined =>
  run && speedChangeable(run) ? { fast: run.fast, onChange } : undefined

/**
 * A running session's speed: the model picker with only its Fast row (the session's model is fixed). Each pick flips
 * the speed. It has its own action, so a change and a send never refuse each other, and a change that fails says why
 * beside it. The thread view's reply box and a goal's composer, continuing a run, both show it.
 */
export function SpeedPicker({ provider, model, speed, disabled }: { provider: Provider; model: string; speed: RunSpeed; disabled?: boolean }) {
  const { fast, onChange } = speed
  const { run, error } = useAction()
  const choice = useMemo(() => ({ provider, model, effort: null, fast }), [provider, model, fast])
  const change = useCallback((next: AgentChoice) => void run(() => onChange(next.fast)), [run, onChange])
  return (
    <>
      <ModelPicker speedOnly choice={choice} onChange={change} disabled={disabled} />
      {error && (
        <Text variant="body-sm" tone="system-destructive" as="span" role="alert">
          {error}
        </Text>
      )}
    </>
  )
}
