import { Button, Tag, useDropdown } from '@orbit/design-system'
import { FolderPlus } from 'lucide-react'
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode, SetStateAction } from 'react'
import { errorMessage } from '../../shared/errors'
import { folderName, SCRATCH_LABEL } from '../board/folders'
import dialogStyles from '../dialog.module.css'
import { MenuList } from '../MenuList'
import type { MenuItem } from '../MenuList'
import type { useAction } from '../state/useAction'
import { CHOOSE_FOLDER, folderLabels } from './FolderPicker'
import styles from './SessionComposer.module.css'

/** The `+` menu's row, and the shared folder control's button, that adds an extra folder. */
export const ADD_FOLDER = 'Add folder'

/**
 * The recent folders worth offering as an extra: neither the main folder nor one already added. Every path here is
 * absolute (main's lists, the run's folder, the native dialog's pick), so a folder is the same one only when its path
 * is. Main is what refuses the main folder (or one inside it) when the list is saved or the session starts; this only
 * leaves it out of the rows.
 */
export const addable = (recent: readonly string[], main: string | null, extras: readonly string[]): string[] =>
  recent.filter((f) => f !== main && !extras.includes(f))

/**
 * A folder list read from main once, when `enabled` first holds (the caller passes a fresh `read` each render): `list`
 * is null until it resolves, and none once it fails, with `error` saying why. `retry` reads it again; `set` puts in
 * what a save kept, which ends any failed read's error (the list is known again).
 */
export function useFolderList(read: () => Promise<string[]>, enabled = true) {
  const [list, setList] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef(read)
  latest.current = read
  const live = useRef(true)
  const started = useRef(false)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const load = () => {
    setError(null)
    latest.current().then(
      (folders) => live.current && setList(folders),
      (err: unknown) => live.current && setError(errorMessage(err)),
    )
  }
  useEffect(() => {
    if (!enabled || started.current) return
    started.current = true
    load()
  }, [enabled]) // eslint-disable-line react-hooks/exhaustive-deps
  const set = (next: SetStateAction<string[] | null>) => {
    setError(null)
    setList(next)
  }
  return { list: list ?? (error ? NO_FOLDERS : null), error, retry: load, set }
}

/**
 * The recent working folders the folder rows offer, read once when `enabled` first holds: `list` is null until read.
 * A failed read is logged and offers none; Choose folder… still works without them. `set` puts in a folder picked
 * since.
 */
export function useRecentFolders(read: () => Promise<string[]>, enabled = true) {
  const { list, error, set } = useFolderList(read, enabled)
  useEffect(() => {
    if (error) console.warn(`[orbit] the recent folders did not load: ${error}`)
  }, [error])
  return { list, set }
}

/** No folders, one array for every render, where a list is not there yet. */
export const NO_FOLDERS: string[] = []

/** Which of a list of extra folders (absolute) are gone, as main finds them (orbit:sessions:goneFolders). */
export const GoneFolders = createContext<(folders: string[]) => Promise<string[]>>(async () => [])

const NONE: ReadonlySet<string> = new Set()

/**
 * The extra folders whose chips show missing: after an action failed (a refused send or save), the ones main finds gone
 * (a refusal names only the first, so main is asked about all of them); none while nothing failed. A check that fails
 * is logged and marks none.
 */
export function useGoneFolders(error: string | null, extras: readonly string[]): ReadonlySet<string> {
  const check = useContext(GoneFolders)
  const [gone, setGone] = useState(NONE)
  const key = error === null || extras.length === 0 ? null : `${error}\0${extras.join('\n')}`
  useEffect(() => {
    setGone(NONE)
    if (key === null) return
    let live = true
    check([...extras]).then(
      (list) => live && setGone(new Set(list)),
      (err: unknown) => console.warn(`[orbit] could not check which extra folders are gone: ${errorMessage(err)}`),
    )
    return () => {
      live = false
    }
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  return key === null ? NONE : gone
}

/**
 * The rows that add a folder: each recent one (named as FolderPicker names them), then Choose folder…, whose pick is
 * added too. `onChoose` shows its own failure and resolves null (FolderSetProps.onChoose); one that rejects anyway is
 * logged, never left unhandled.
 */
export function addFolderRows(recent: readonly string[], onAdd: (folder: string) => void, onChoose: () => Promise<string | null>): MenuItem[] {
  const labels = folderLabels([...recent])
  return [
    // A folder called Scratch reads as its path, as in FolderPicker.
    ...recent.map((f, i) => ({ label: labels[i] === SCRATCH_LABEL ? f : labels[i]!, onSelect: () => onAdd(f) })),
    {
      label: CHOOSE_FOLDER,
      onSelect: () =>
        void onChoose().then(
          (picked) => picked && onAdd(picked),
          (err: unknown) => console.error('[orbit] choosing a folder failed:', err),
        ),
    },
  ]
}

/**
 * A composer's add and remove of extra folders, run as its action (so a refusal shows as its error line): `save` keeps
 * the new list (held for a start, saved to the session for a reply, where main's refusal is the error). A duplicate
 * saves nothing. `choose` opens the native folder dialog, resolving null when cancelled or failed.
 */
function folderEdits(
  action: ReturnType<typeof useAction>,
  { extras, save, chooseFolder }: { extras: string[]; save(next: string[]): Promise<unknown>; chooseFolder(): Promise<string | null> },
) {
  return {
    add: (folder: string) => {
      if (!extras.includes(folder)) void action.run(() => save([...extras, folder]))
    },
    remove: (folder: string) => void action.run(() => save(extras.filter((f) => f !== folder))),
    choose: async (): Promise<string | null> => {
      let picked: string | null = null
      await action.run(async () => {
        picked = await chooseFolder()
      })
      return picked
    },
  }
}

/**
 * A session's extra folders as chips in a control row: each the design system's tag, named by its folder with its path
 * as the title, and a remove button unless `onRemove` is absent. A folder that is gone shows as missing (the warning
 * tag), with its remove button still there. Nothing when there are none.
 */
export function FolderChips({
  extras,
  missing,
  disabled,
  onRemove,
}: {
  extras: readonly string[]
  missing?: ReadonlySet<string>
  disabled?: boolean
  onRemove?(folder: string): void
}) {
  if (extras.length === 0) return null
  // A chip's remove button and its name together, or neither (Tag requires both).
  const removable = (folder: string, name: string): { onRemove(): void; removeLabel: string; removeDisabled?: boolean } | { onRemove?: undefined } =>
    onRemove ? { onRemove: () => onRemove(folder), removeLabel: `Remove folder ${name}`, removeDisabled: disabled } : {}
  return (
    <span role="list" aria-label="Extra folders" className={styles.chips}>
      {extras.map((folder) => {
        const gone = missing?.has(folder) ?? false
        const name = folderName(folder)
        return (
          <Tag
            key={folder}
            role="listitem"
            color={gone ? 'warning' : 'outline'}
            title={gone ? `${folder} is gone` : folder}
            data-missing={gone || undefined}
            labelClassName={styles.chipName}
            {...removable(folder, name)}
          >
            {name}
          </Tag>
        )
      })}
    </span>
  )
}

/**
 * Adding extra folders, from the `+` menu (PlusMenu) or the Add folder button (FolderSet): the recent folders worth
 * offering (addable), what adds one, and the native folder dialog (null when cancelled); `disabled` keeps the Add folder
 * row in place but off (a held list of recent folders is not there yet, or the list cannot change now). `onOpen` says
 * the menu opened, so a read of the recent folders waits until Chad looks for them.
 */
export interface FolderMenu {
  recent: string[]
  onAdd(folder: string): void
  onChoose(): Promise<string | null>
  disabled?: boolean
  onOpen?(): void
}

export interface ExtraFolderOptions {
  extras: string[]
  /** The session's main folder, never offered as an extra (main refuses it); null when it has none (the Tasks list). */
  main: string | null
  /** Recent folders, newest first: a list the caller holds (null while it is read), or a read made once the menu first opens. */
  recent: string[] | null | (() => Promise<string[]>)
  /** Keeps a new list (folderEdits); absent where the list cannot change: the chips have no remove, and there is no menu. */
  save?(next: string[]): Promise<unknown>
  /** The native folder dialog behind Choose folder…; null when cancelled. */
  chooseFolder?(): Promise<string | null>
  /** Add folder shows off (the extra folders are not read yet, or cannot change now). */
  disabled?: boolean
}

/**
 * One composer's extra-folder controls (Start, Reply, Tell, the send dialog): the chips, marked missing after a failed
 * action (useGoneFolders), each with a remove where the list can change, and the menu that adds one (FolderMenu),
 * undefined where it cannot. Edits run as `action`, so a refusal shows as its error line.
 */
export function useExtraFolders(action: ReturnType<typeof useAction>, { extras, main, recent, save, chooseFolder, disabled }: ExtraFolderOptions): { chips: ReactNode; menu: FolderMenu | undefined } {
  const [opened, setOpened] = useState(false)
  const lazy = typeof recent === 'function' ? recent : null
  const read = useRecentFolders(lazy ?? noRecent, lazy !== null && opened).list
  const offered = lazy ? read : (recent as string[] | null)
  const missing = useGoneFolders(action.error, extras)
  const edits = save ? folderEdits(action, { extras, save, chooseFolder: chooseFolder ?? noRecentPick }) : null
  return {
    chips: <FolderChips extras={extras} missing={missing} disabled={action.busy} onRemove={edits?.remove} />,
    menu: edits
      ? {
          recent: addable(offered ?? NO_FOLDERS, main, extras),
          onAdd: edits.add,
          onChoose: edits.choose,
          // A held list not there yet keeps Add folder off; a read made on opening fills its rows in when it lands.
          disabled: (disabled ?? false) || (lazy === null && offered === null),
          onOpen: () => setOpened(true),
        }
      : undefined,
  }
}

const noRecent = async (): Promise<string[]> => NO_FOLDERS
const noRecentPick = async (): Promise<string | null> => null

/**
 * The shared folder control where there is no `+` menu to add from (SendDialog): the extra folders' chips
 * (useExtraFolders), then an Add folder button whose menu lists the recent folders and Choose folder…. A composer shows
 * the chips and adds from its `+` menu (PlusMenu) instead.
 */
export function FolderSet({ chips, menu }: { chips: ReactNode; menu: FolderMenu | undefined }) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  return (
    <>
      {chips}
      {menu && (
        <div ref={rootRef} className={dialogStyles.menuRoot}>
          <Button
            ref={triggerRef}
            hierarchy="ghost"
            size="sm"
            iconOnly
            startIcon={<FolderPlus />}
            aria-label={ADD_FOLDER}
            title={ADD_FOLDER}
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={menu.disabled}
            onClick={() => {
              if (!open) menu.onOpen?.()
              setOpen(!open)
            }}
          />
          {open && <MenuList label={ADD_FOLDER} items={addFolderRows(menu.recent, menu.onAdd, menu.onChoose)} onClose={close} className={styles.menu} />}
        </div>
      )}
    </>
  )
}
