import { ChevronDown } from 'lucide-react'
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import styles from './control.module.css'
import dropdownStyles from './Dropdown.module.css'
import { Icon } from './Icon'
import { cx } from './internal'

export type DropdownHierarchy = 'secondary' | 'ghost'
export type DropdownSize = 'xs' | 'sm'

export interface DropdownProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** The visible text: what is chosen now. */
  label: string
  hierarchy?: DropdownHierarchy
  size?: DropdownSize
  /** A glyph before the label. */
  icon?: ReactNode
}

/**
 * The button that opens a menu: its label and a chevron, filled (ghost) or outlined (secondary) while its menu is open
 * (`aria-expanded`). Native props and the ref go to the `<button>`.
 */
export const Dropdown = forwardRef<HTMLButtonElement, DropdownProps>(function Dropdown(
  { label, hierarchy = 'secondary', size = 'sm', icon, type = 'button', className, ...props },
  ref,
) {
  return (
    <button ref={ref} type={type} className={cx(styles.control, dropdownStyles.dropdown, className)} data-hierarchy={hierarchy} data-size={size} {...props}>
      {icon != null && <Icon icon={icon} size={size} className={styles.glyph} />}
      <span className={dropdownStyles.label}>{label}</span>
      <Icon icon={<ChevronDown />} size={size} className={styles.glyph} />
    </button>
  )
})
