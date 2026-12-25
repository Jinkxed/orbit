import { Input, Text } from '@orbit/design-system'
import { Layers } from 'lucide-react'
import type { ReactNode } from 'react'
import { GROUP_LABEL_MAX } from '../../shared/board'
import { ColumnHead } from '../board/status'
import type { DropSpot } from '../state/useDragDrop'
import { GroupMenu, useGroupCard } from './groupControls'
import styles from './GroupSection.module.css'

/** A named drop target. Pages keep their own row layout and count only visible members. */
export function GroupSection({ group, count, children, onRename, onDissolve, drop, naming, onNamed, className, headingClassName }: {
  group: { id: string; label: string }
  count: number
  children: ReactNode
  className: string
  headingClassName: string
  onRename(groupId: string, label: string): Promise<unknown>
  onDissolve(groupId: string): Promise<unknown>
  drop?: DropSpot
  naming: boolean
  onNamed(): void
}) {
  const { run, busy, error, edit } = useGroupCard({
    name: group.label, onRename: label => onRename(group.id, label), naming, onNamed,
  })
  return (
    <section {...drop?.props} aria-label={group.label} className={drop?.active ? `${className} ${styles.dropOn}` : className}>
      <ColumnHead
        className={headingClassName}
        icon={<Layers size={14} aria-hidden className={styles.groupMark} />}
        label={
          edit.editing ? (
            <Input
              size="sm"
              className={styles.groupNameField}
              aria-label="Group name"
              maxLength={GROUP_LABEL_MAX}
              onFocus={(e) => e.target.select()}
              {...edit.inputProps}
            />
          ) : (
            <button type="button" className={styles.groupName} aria-label={`Rename ${group.label}`} title={group.label} disabled={busy} onClick={edit.begin}>
              {group.label}
            </button>
          )
        }
        count={count}
        action={<GroupMenu name={group.label} onRename={edit.begin} onDissolve={() => void run(() => onDissolve(group.id))} />}
      />
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      {children}
    </section>
  )
}
