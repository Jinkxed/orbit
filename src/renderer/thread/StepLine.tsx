import { Text } from '@orbit/design-system'
import type { Provider, SessionStep } from '../../shared/types'
import { ToolIcon } from './ToolIcon'
import { stepLine } from './toolViews'

/**
 * A step in its thread's own words, on one line: its tool call's icon and "Label target", else its line of text, named
 * in full on hover. `short` cuts it for a card (stepLine). Nothing when the step says nothing.
 */
export function StepLine({
  provider,
  step,
  short = false,
  className,
  lineClassName,
}: {
  provider: Provider
  step: SessionStep | null | undefined
  short?: boolean
  className?: string
  /** The line's own class, which cuts it short to fit (an ellipsis). */
  lineClassName?: string
}) {
  const s = stepLine(provider, step, short)
  if (!s) return null
  return (
    <Text variant="body-xs" tone="tertiary" as="span" className={className} title={s.line}>
      {s.view && <ToolIcon view={s.view} />}
      <span className={lineClassName}>{s.line}</span>
    </Text>
  )
}
