import { Tag, Text } from '@orbit/design-system'
import type { TextTone, TextVariant } from '@orbit/design-system'
import type { Decision } from '../../shared/types'
import styles from './Decisions.module.css'
import shared from './shared.module.css'

/** The label every piece of generated text carries until Chad confirms or edits it. */
export function GeneratedTag() {
  return (
    <Tag color="lilac">
      Generated
    </Tag>
  )
}

/** Beside Generated on a candidate whose text came from a connector lookup rather than the agent's turn. */
export function LookupTag() {
  return (
    <Tag color="outline">
      Found by connector lookup
    </Tag>
  )
}

/** Who wrote a decision's text: Chad's own (or confirmed) text, or generated text he has not taken on. */
export function MadeBy({ decision }: { decision: Pick<Decision, 'madeBy' | 'source'> }) {
  return (
    <span className={shared.madeBy}>
      {decision.madeBy === 'chad' ? (
        <Tag color="outline">
          Your decision
        </Tag>
      ) : (
        <>
          <GeneratedTag />
          {decision.source === 'lookup' && <LookupTag />}
        </>
      )}
    </span>
  )
}

/** One line of generated text, verbatim, with its Generated label beside it. */
export function GeneratedLine({
  text,
  variant = 'body-sm',
  tone = 'secondary',
}: {
  text: string
  variant?: TextVariant
  tone?: TextTone
}) {
  return (
    <span className={styles.generatedLine}>
      <Text variant={variant} tone={tone} as="span" className={shared.verbatim}>
        {text}
      </Text>
      <GeneratedTag />
    </span>
  )
}
