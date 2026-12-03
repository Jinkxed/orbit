import { Button, Text } from '@orbit/design-system'
import { useAction } from '../state/useAction'
import styles from './ThreadView.module.css'

/**
 * The folders macOS kept this session's tools from, each named, and the way to allow them: System Settings at Privacy
 * & Security > Files and Folders, opened by main.
 */
export function FolderAccessNotice({ folders, onOpenSettings }: { folders: string[]; onOpenSettings(): Promise<void> }) {
  const open = useAction()
  return (
    <section aria-label="Folder access" className={styles.folderNotice}>
      {folders.map((folder) => (
        <Text key={folder} variant="body-sm" tone="secondary" as="p" className={styles.heldNote}>
          {`macOS blocked Orbit from reading ${folder}. Allow it in Privacy & Security > Files and Folders.`}
        </Text>
      ))}
      <div>
        <Button hierarchy="secondary" size="xs" disabled={open.busy} onClick={() => void open.run(onOpenSettings)}>
          Open Privacy settings
        </Button>
      </div>
      {open.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {open.error}
        </Text>
      )}
    </section>
  )
}
