import { Button } from '@orbit/design-system'
import { DAY_SHORT } from '../../shared/schedule'
import styles from './Settings.module.css'

/** A row of day buttons, Sun to Sat, each pressed while its day is on; a press turns it on or off (the days kept in order). */
export function DayToggles({ label, days, onChange, disabled }: { label: string; days: readonly number[]; onChange(days: number[]): void; disabled?: boolean }) {
  const toggle = (day: number) => onChange(days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort((a, b) => a - b))
  return (
    <div role="group" aria-label={label} className={styles.days}>
      {DAY_SHORT.map((name, day) => {
        const on = days.includes(day)
        return (
          <Button key={name} hierarchy={on ? 'primary' : 'secondary'} aria-pressed={on} disabled={disabled} onClick={() => toggle(day)}>
            {name}
          </Button>
        )
      })}
    </div>
  )
}
