import { forwardRef, type HTMLAttributes } from 'react'
import { cx } from './internal'
import styles from './VisuallyHidden.module.css'

/** Words for screen readers only: out of sight, still read. */
export const VisuallyHidden = forwardRef<HTMLSpanElement, HTMLAttributes<HTMLSpanElement>>(function VisuallyHidden({ className, ...props }, ref) {
  return <span ref={ref} className={cx(styles.hidden, className)} {...props} />
})
