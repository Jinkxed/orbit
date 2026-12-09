import { X } from 'lucide-react'
import { forwardRef, type HTMLAttributes, type ReactNode } from 'react'
import { Icon } from './Icon'
import { cx } from './internal'
import styles from './Tag.module.css'

/** A tint with its text in the tint's own hue, or a hairline (`outline`). */
export type TagColor = 'default' | 'warning' | 'lilac' | 'outline'

interface TagBaseProps extends HTMLAttributes<HTMLSpanElement> {
  children: ReactNode
  color?: TagColor
  /** A class on the label, as for a cap on its width (it ends in an ellipsis past it). */
  labelClassName?: string
}

/** A tag with a remove button names it: `removeLabel` comes with `onRemove`, never one without the other. */
export type TagProps = TagBaseProps &
  (
    | { onRemove?: undefined; removeLabel?: undefined; removeDisabled?: undefined }
    | {
        /** Makes the tag one Chad can take away: a remove button after its label, which calls this. */
        onRemove(): void
        /** The remove button's accessible name, as "Remove folder vale". */
        removeLabel: string
        removeDisabled?: boolean
      }
  )

/** A short label in a small square-cornered chip: a state, a kind, a count, or a pick with its remove button. */
export const Tag = forwardRef<HTMLSpanElement, TagProps>(function Tag(
  { children, color = 'default', className, labelClassName, onRemove, removeLabel, removeDisabled, ...props },
  ref,
) {
  return (
    <span ref={ref} {...props} className={cx(styles.tag, className)} data-color={color}>
      <span className={cx(styles.label, labelClassName)}>{children}</span>
      {onRemove && (
        <button type="button" aria-label={removeLabel} className={styles.remove} disabled={removeDisabled} onClick={onRemove}>
          <Icon icon={<X />} size="xs" />
        </button>
      )}
    </span>
  )
})
