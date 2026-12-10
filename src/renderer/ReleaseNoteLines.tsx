import { Text } from '@orbit/design-system'
import styles from './ReleaseNoteLines.module.css'

/** A release's notes as a plain bulleted list, in the bell and in Settings > Release notes alike. */
export function ReleaseNoteLines({ notes }: { notes: string[] }) {
  return (
    <ul className={styles.lines}>
      {notes.map((line, i) => (
        <li key={i}>
          <Text variant="body-sm" tone="secondary">
            {line}
          </Text>
        </li>
      ))}
    </ul>
  )
}
