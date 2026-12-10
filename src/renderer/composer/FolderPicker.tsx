import { Dropdown, useDropdown } from '@orbit/design-system'
import { FolderOpen } from 'lucide-react'
import { SCRATCH } from '../../shared/thread'
import { folderName, SCRATCH_LABEL } from '../board/folders'
import dialogStyles from '../dialog.module.css'
import { MenuList } from '../MenuList'
import type { MenuItem } from '../MenuList'
import shared from '../shared.module.css'
import styles from './SessionComposer.module.css'

export const CHOOSE_FOLDER = 'Choose folder…'

/**
 * Each folder's menu label: its last name, or its last two names when another recent folder shares the last one, or
 * the whole path when even that repeats. Labels key the menu rows, so they stay distinct.
 */
export function folderLabels(folders: string[]): string[] {
  const tail = (f: string, n: number) => f.split('/').filter(Boolean).slice(-n).join('/') || f
  const byName = folders.map((f) => tail(f, 1))
  return folders.map((f, i) => {
    if (byName.filter((n) => n === byName[i]).length === 1) return byName[i]!
    const two = tail(f, 2)
    return folders.filter((o) => tail(o, 2) === two).length === 1 ? two : f
  })
}

/**
 * Where a new session runs: Scratch (a new folder of its own), a recent folder, or one picked in the native dialog.
 * Without `scratch`, Scratch is not offered (a shift needs a project of Chad's).
 */
export function FolderPicker({
  value,
  recent,
  disabled,
  scratch = true,
  onChange,
  onChoose,
}: {
  /** An absolute folder, or SCRATCH. */
  value: string | null
  recent: string[]
  disabled?: boolean
  scratch?: boolean
  onChange(folder: string): void
  /** Opens the native folder dialog. */
  onChoose(): void
}) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const labels = folderLabels(recent)
  const items: MenuItem[] = [
    ...(scratch ? [{ label: SCRATCH_LABEL, onSelect: () => onChange(SCRATCH) }] : []),
    // A folder of Chad's that is itself called Scratch reads as its path, so the two rows never look (or key) alike.
    ...recent.map((f, i) => ({ label: labels[i] === SCRATCH_LABEL ? f : labels[i]!, onSelect: () => onChange(f) })),
    { label: CHOOSE_FOLDER, onSelect: onChoose },
  ]
  const shown = value ? folderName(value) : 'Choose folder'
  return (
    <div ref={rootRef} className={dialogStyles.menuRoot} title={value ?? undefined}>
      <Dropdown
        ref={triggerRef}
        hierarchy="ghost"
        size="sm"
        // A folder's name reads exactly as on disk.
        className={shared.verbatimControl}
        icon={<FolderOpen />}
        label={shown}
        aria-label={`Folder: ${shown}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      />
      {open && <MenuList label="Folder" items={items} onClose={close} className={styles.menu} />}
    </div>
  )
}
