import { Text } from '@orbit/design-system'
import { sectionHeadlines, thoughtHeadline } from '../../shared/text'
import type { ThreadItem } from '../../shared/thread'
import type { Provider, SessionStep } from '../../shared/types'
import { ELLIPSIS } from '../../shared/untrusted'
import { StatusIcon } from '../board/status'
import { useTurnTime } from '../state/useNow'
import styles from './LiveStatus.module.css'
import { StepLine } from './StepLine'
import { stepLine } from './toolViews'

/**
 * The step as the live block shows it under a thread: without what the thread already shows just above it. The thread
 * can hold the same words the step carries (a Gemini step's thinking shown as its text, a line of text the agent just
 * wrote), and the block saying them again would read as a stutter, so a headline or a text line equal to the newest
 * assistant item's in the running turn is left out.
 */
export function unshownStep(step: SessionStep, items: readonly ThreadItem[]): SessionStep {
  const last = runningAnswer(items)
  if (!last) return step
  const { thought, text, ...rest } = step
  // The step's text is one message's first line cut short; the item may join several messages, so it is looked for in it.
  const shown = text !== null && step.tool === null && last.text.replace(/\s+/g, ' ').includes(text.endsWith(ELLIPSIS) ? text.slice(0, -ELLIPSIS.length) : text)
  return {
    ...rest,
    text: shown ? null : text,
    ...(thought && thought !== thoughtHeadline(last.text) && !sectionHeadlines(last.text).includes(thought) ? { thought } : {}),
  }
}

/** The newest assistant item of the turn running now: none before the newest message from the user, which started it. */
function runningAnswer(items: readonly ThreadItem[]): Extract<ThreadItem, { kind: 'assistant' }> | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'user') return null
    if (item.kind === 'assistant') return item
  }
  return null
}

/**
 * The end of a thread while its session's turn runs (TOOL-395): Working's spinning arc beside what the agent is thinking
 * about (its headline), the step it is on under that (its newest tool call, else its newest line), and how long the
 * turn has run. Without a headline the step leads alone; with neither, "Working". Each line is cut to fit and named in
 * full on hover, so the thread does not move as the words change. It is a polite live region: a screen reader hears
 * what the agent moves on to, but not the clock.
 */
export function LiveStatus({ provider, step }: { provider: Provider; step: SessionStep }) {
  const { thought } = step
  const hasStep = stepLine(provider, step) !== null
  return (
    <li className={styles.live} aria-live="polite" aria-label="Working now">
      <span className={styles.head}>
        <StatusIcon status="working" />
        {thought ? (
          <Text variant="body-sm" tone="secondary" as="span" className={styles.line} title={thought}>
            {thought}
          </Text>
        ) : hasStep ? (
          <StepLine provider={provider} step={step} variant="body-sm" tone="secondary" className={styles.step} lineClassName={styles.line} />
        ) : (
          <Text variant="body-sm" tone="secondary" as="span">
            Working
          </Text>
        )}
        {step.startedAt && <Elapsed startedAt={step.startedAt} />}
      </span>
      {thought && hasStep && <StepLine provider={provider} step={step} className={styles.under} lineClassName={styles.line} />}
    </li>
  )
}

/**
 * How long the turn has run, moving on every second (the board card's clock, useTurnTime). Only it re-renders each
 * second, and it is left out of the live region (aria-live off) so a screen reader is not told every tick.
 */
function Elapsed({ startedAt }: { startedAt: string }) {
  const time = useTurnTime(startedAt)
  if (!time) return null
  return (
    <Text variant="body-sm" tone="tertiary" as="span" className={styles.elapsed} aria-live="off">
      {time}
    </Text>
  )
}
