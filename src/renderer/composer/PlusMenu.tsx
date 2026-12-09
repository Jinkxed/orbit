import { Button, useDropdown } from '@orbit/design-system'
import { Plus } from 'lucide-react'
import { useState } from 'react'
import dialogStyles from '../dialog.module.css'
import { MenuList } from '../MenuList'
import type { MenuItem } from '../MenuList'
import { useFilePicker } from './Attachments'
import { ADD_FOLDER, addFolderRows, type FolderMenu } from './FolderSet'
import { labelled } from './labelled'
import styles from './SessionComposer.module.css'
import type { PendingAttachments } from './useAttachments'

const ATTACH_FILES = 'Attach files'

export interface PlusMenuProps {
  attachments: PendingAttachments
  /** Where the session can take extra folders (useExtraFolders): the Add folder row's. Absent: no Add folder row. */
  folders?: FolderMenu | undefined
  disabled?: boolean
  /** Names the box this `+` belongs to, where another composer shares the screen (ComposerShell's `label`). */
  label?: string
}

/**
 * The `+` at the start of a composer's control row: a menu of Attach files (the system's file picker, for any file) and
 * Add folder, which turns the menu into the recent folders and Choose folder…. Where no folder can be added (the dot,
 * a session Orbit does not run), `+` opens the file picker at once.
 */
export function PlusMenu({ attachments, folders, disabled, label }: PlusMenuProps) {
  const picker = useFilePicker(attachments)
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const [showFolders, setShowFolders] = useState(false)
  if (!folders) {
    return (
      <>
        <Button hierarchy="ghost" size="sm" iconOnly startIcon={<Plus />} aria-label={labelled(ATTACH_FILES, label)} title={ATTACH_FILES} disabled={disabled} onClick={picker.open} />
        {picker.input}
      </>
    )
  }
  const items: MenuItem[] = showFolders
    ? addFolderRows(folders.recent, folders.onAdd, folders.onChoose)
    : [
        { label: ATTACH_FILES, onSelect: picker.open },
        // The pick closes the menu first; this opens it again on the folder rows.
        {
          label: ADD_FOLDER,
          disabled: folders.disabled,
          onSelect: () => {
            setShowFolders(true)
            setOpen(true)
          },
        },
      ]
  return (
    <div ref={rootRef} className={dialogStyles.menuRoot}>
      <Button
        ref={triggerRef}
        hierarchy="ghost"
        size="sm"
        iconOnly
        startIcon={<Plus />}
        aria-label={labelled('Add', label)}
        title="Attach files or add a folder"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (!open) folders.onOpen?.()
          setShowFolders(false)
          setOpen(!open)
        }}
      />
      {/* Keyed by page, so the folder rows take focus as a menu of their own. */}
      {open && <MenuList key={showFolders ? 'folders' : 'add'} label={showFolders ? ADD_FOLDER : 'Add'} items={items} onClose={close} className={styles.menu} />}
      {picker.input}
    </div>
  )
}
