import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import buttonStyles from './Button.module.css'
import styles from './control.module.css'
import { Icon } from './Icon'
import { cx } from './internal'

export type ButtonHierarchy = 'primary' | 'secondary' | 'tertiary' | 'destructive' | 'ghost' | 'link'
export type ButtonSize = 'xs' | 'sm'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  hierarchy?: ButtonHierarchy
  size?: ButtonSize
  /** A glyph before the label; with `iconOnly`, the whole face. Sized to the button. */
  startIcon?: ReactNode
  /** A glyph after the label. */
  endIcon?: ReactNode
  /**
   * A round button showing only `startIcon`. Name it with `aria-label` (or `aria-labelledby`); any children are read
   * to screen readers only.
   */
  iconOnly?: boolean
}

/** A pill button. It never submits a form unless `type="submit"` says so. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { hierarchy = 'secondary', size = 'sm', startIcon, endIcon, iconOnly = false, type = 'button', className, children, ...props },
  ref,
) {
  const glyph = (icon: ReactNode) => icon != null && <Icon icon={icon} size={size} className={styles.glyph} />
  return (
    <button
      ref={ref}
      type={type}
      className={cx(styles.control, buttonStyles.button, className)}
      data-hierarchy={hierarchy}
      data-size={size}
      data-icon-only={iconOnly || undefined}
      {...props}
    >
      {glyph(startIcon)}
      {iconOnly ? (
        children != null && <span className={buttonStyles.srOnly}>{children}</span>
      ) : (
        <>
          <span>{children}</span>
          {glyph(endIcon)}
        </>
      )}
    </button>
  )
})
