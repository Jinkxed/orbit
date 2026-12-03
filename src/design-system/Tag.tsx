import { forwardRef, type HTMLAttributes, type ReactNode } from 'react'
import { cx } from './internal'
import styles from './Tag.module.css'

/** A tint with its text in the tint's own hue, or a hairline (`outline`). */
export type TagColor = 'default' | 'warning' | 'lilac' | 'outline'

export interface TagProps extends HTMLAttributes<HTMLSpanElement> {
  children: ReactNode
  color?: TagColor
}

/** A short label in a small square-cornered chip: a state, a kind, a count. */
export const Tag = forwardRef<HTMLSpanElement, TagProps>(function Tag({ children, color = 'default', className, ...props }, ref) {
  return (
    <span ref={ref} {...props} className={cx(styles.tag, className)} data-color={color}>
      <span className={styles.label}>{children}</span>
    </span>
  )
})
