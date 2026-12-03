import { forwardRef, type HTMLAttributes, type ReactNode } from 'react'
import { cx } from './internal'
import styles from './Icon.module.css'

/** xs sits beside small text, sm beside body text and in small controls. */
export type IconSize = 'xs' | 'sm' | 'md'

export interface IconProps extends Omit<HTMLAttributes<HTMLSpanElement>, 'children'> {
  /** The glyph: an `<svg>` (a lucide icon) or an `<img>`. It fills the box, less a hairline inset. */
  icon: ReactNode
  size?: IconSize
}

/**
 * A glyph in a square box of the icon scale, in the current text color. Hidden from assistive tech unless it is
 * named (`aria-label` or `aria-labelledby`), when it reads as an image.
 */
export const Icon = forwardRef<HTMLSpanElement, IconProps>(function Icon({ icon, size = 'md', className, ...props }, ref) {
  const named = props['aria-label'] !== undefined || props['aria-labelledby'] !== undefined
  return (
    <span ref={ref} role={named ? 'img' : undefined} aria-hidden={named ? undefined : true} {...props} className={cx(styles.icon, className)} data-size={size}>
      {icon}
    </span>
  )
})
