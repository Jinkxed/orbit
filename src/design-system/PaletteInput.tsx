import { Search, X } from 'lucide-react'
import { forwardRef, type InputHTMLAttributes } from 'react'
import styles from './PaletteInput.module.css'

export interface PaletteInputProps extends InputHTMLAttributes<HTMLInputElement> {
  scope?: { label: string; title?: string; clear(): void }
  onDismiss(): void
}

/** A palette's search line. Keep focus in the input on pointer presses, including when removing a scope. */
export const PaletteInput = forwardRef<HTMLInputElement, PaletteInputProps>(function PaletteInput({ scope, onDismiss, ...input }, ref) {
  return (
    <div className={styles.line}>
      <Search size={19} aria-hidden />
      {scope && (
        <button type="button" className={styles.scope} title={scope.title} aria-label={`Remove scope: ${scope.label}`}
          onMouseDown={(e) => e.preventDefault()} onClick={scope.clear}>
          <span>{scope.label}</span>
          <X size={13} aria-hidden />
        </button>
      )}
      <input {...input} ref={ref} className={styles.entry} />
      <button type="button" className={styles.escape} aria-label="Close search" onClick={onDismiss}>Esc</button>
    </div>
  )
})
