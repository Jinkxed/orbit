import { ChevronsUpDown, Search as SearchGlyph } from 'lucide-react'
import { forwardRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { useFieldId } from './Field'
import styles from './fields.module.css'
import { Icon } from './Icon'
import { cx } from './internal'

export type InputSize = 'sm'
export type SearchSize = 'xs'
export type SelectSize = 'sm'
/** `enabled` shows its label as a placeholder (nothing chosen); `filled` as a value. */
export type SelectState = 'enabled' | 'filled' | 'disabled'

/** Native props and the ref go to the `<input>`; `className` goes to the bordered box around it. */
export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: InputSize
  /** A glyph at the start of the box. */
  icon?: ReactNode
}

/** A one-line text field in a bordered box. */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ size = 'sm', icon, disabled, className, id, ...props }, ref) {
  const fieldId = useFieldId(id)
  return (
    <div className={cx(styles.box, styles.input, className)} data-size={size} data-disabled={disabled || undefined}>
      {icon != null && <Icon icon={icon} size={size} />}
      <input ref={ref} className={styles.entry} disabled={disabled} id={fieldId} {...props} />
    </div>
  )
})

/** Native props and the ref go to the `<input type="search">`; `className` goes to the pill around it. */
export interface SearchProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size' | 'type'> {
  size?: SearchSize
}

/** A search field: a magnifier and the text, in a pill. */
export const Search = forwardRef<HTMLInputElement, SearchProps>(function Search({ size = 'xs', disabled, className, id, ...props }, ref) {
  const fieldId = useFieldId(id)
  return (
    <div className={cx(styles.box, styles.search, className)} data-size={size} data-disabled={disabled || undefined}>
      <Icon icon={<SearchGlyph />} size={size} className={styles.glyph} />
      <input ref={ref} type="search" className={styles.entry} disabled={disabled} id={fieldId} {...props} />
    </div>
  )
})

/** Native props, `className` and the ref all go to the `<textarea>`. */
export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>

/** A text box for several lines, three tall at least, that the user can stretch taller. */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ className, id, ...props }, ref) {
  const fieldId = useFieldId(id)
  return <textarea ref={ref} className={cx(styles.textarea, className)} id={fieldId} {...props} />
})

/** Native props and the ref go to the `<button>`; `state="disabled"` disables it. */
export interface SelectProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'disabled' | 'value'> {
  /** What is chosen, or what to choose when nothing is. */
  label: ReactNode
  leadingIcon?: ReactNode
  size?: SelectSize
  state?: SelectState
}

/** The field-shaped button that opens a list to choose from, showing the choice. */
export const Select = forwardRef<HTMLButtonElement, SelectProps>(function Select(
  { label, leadingIcon, size = 'sm', state = 'enabled', type = 'button', className, id, ...props },
  ref,
) {
  const fieldId = useFieldId(id)
  return (
    <button ref={ref} type={type} className={cx(styles.box, styles.select, className)} data-size={size} data-state={state} disabled={state === 'disabled'} id={fieldId} {...props}>
      {leadingIcon != null && <Icon icon={leadingIcon} size={size} />}
      <span className={styles.value}>{label}</span>
      <Icon icon={<ChevronsUpDown />} size={size} className={styles.glyph} />
    </button>
  )
})
