import { Input, Text, useDropdown } from '@orbit/design-system'
import { Layers } from 'lucide-react'
import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { GROUP_LABEL_MAX } from '../../shared/board'
import type { SiteGroup } from '../../shared/siteGroups'
import { ColumnHead } from '../board/status'
import { MoreMenu } from '../MenuList'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { useInlineEdit } from '../state/useInlineEdit'
import { litClass } from './SiteRow'
import styles from './Sites.module.css'

export interface SiteGroupSectionProps {
  group: SiteGroup
  /** How many of its sites show (the host filter narrows them). */
  count: number
  /** Its sites as rows, each as its own section would list it (SiteRow, CollectionRow). */
  children: ReactNode
  onRename(groupId: string, label: string): Promise<unknown>
  /** Dissolves it: its sites go back to their own sections. */
  onDissolve(groupId: string): Promise<unknown>
  /** Makes the section a drop target (useSiteDrag): a dragged site joins it. */
  drop?: DropSpot
  /** A drop just made it: its name opens for typing over. */
  naming?: boolean
  /** Its name field closed, saved or not. */
  onNamed?(): void
}

/**
 * One of Chad's groups of sites, as a section of the Sites page: a group mark, its name (a click renames it in place),
 * its count and a More menu (Rename, Dissolve) over its sites' rows, which keep their own actions. A site dragged onto
 * it joins it (`drop`); one a drop just made opens its name for typing (`naming`).
 */
export function SiteGroupSection({ group, count, children, onRename, onDissolve, drop, naming = false, onNamed }: SiteGroupSectionProps) {
  const { run, busy, error } = useAction()
  const edit = useInlineEdit(group.label, (label) => void run(() => onRename(group.id, label)), onNamed)
  useEffect(() => {
    if (naming) edit.begin()
  }, [naming]) // eslint-disable-line react-hooks/exhaustive-deps
  const more = useDropdown<HTMLButtonElement>()
  return (
    <section {...drop?.props} aria-label={group.label} className={litClass(styles.section, drop, styles.dropOn)}>
      <ColumnHead
        className={styles.sectionHead}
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
        action={
          <MoreMenu
            text={group.label}
            label={`Actions for ${group.label}`}
            items={[
              { label: 'Rename', onSelect: edit.begin },
              { label: 'Dissolve', onSelect: () => void run(() => onDissolve(group.id)) },
            ]}
            dropdown={more}
          />
        }
      />
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      <ul className={styles.rows} aria-label={`Sites in ${group.label}`}>
        {children}
      </ul>
    </section>
  )
}
