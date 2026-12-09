import { Text } from '@orbit/design-system'
import type { TextTone, TextVariant } from '@orbit/design-system'
import type { Provider, SessionStep } from '../../shared/types'
import { ToolIcon } from './ToolIcon'
import { stepLine } from './toolViews'

/**
 * A step in its thread's own words, on one line: its tool call's icon and "Label target", else its line of text, named
 * in full on hover. Nothing when the step says nothing.
 */
export function StepLine({
  provider,
  step,
  className,
  lineClassName,
  variant = 'body-xs',
  tone = 'tertiary',
}: {
  provider: Provider
  step: SessionStep | null | undefined
  className?: string
  /** Its type and tone: a quiet small line unless it leads a block (the thread's live status). */
  variant?: TextVariant
  tone?: TextTone
  /** The line's own class, which cuts it short to fit (an ellipsis). */
  lineClassName?: string
}) {
  const s = stepLine(provider, step)
  if (!s) return null
  return (
    <Text variant={variant} tone={tone} as="span" className={className} title={s.line}>
      {s.view && <ToolIcon view={s.view} />}
      <span className={lineClassName}>{s.line}</span>
    </Text>
  )
}
