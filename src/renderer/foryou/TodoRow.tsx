import { Button, HoverTooltip, Input, Tag, Text, useDropdown } from '@orbit/design-system'
import { CalendarPlus, Circle, CircleCheck, MoreHorizontal, Play, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { HTMLAttributes, MouseEvent } from 'react'
import { GROUP_LABEL_MAX } from '../../shared/board'
import { dueLabel } from '../../shared/dates'
import { TODO_KINDS, type TaskGroup, type Todo, type TodoKind, type TodoPatch } from '../../shared/types'
import boardStyles from '../board/Board.module.css'
import { HostBadge } from '../board/brands'
import { DoneCheck } from '../board/status'
import { PROVIDER_LABEL } from '../composer/send'
import dialogStyles from '../dialog.module.css'
import { MenuList } from '../MenuList'
import type { MenuItem } from '../MenuList'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { useInlineEdit } from '../state/useInlineEdit'
import { TabMenu } from '../tabs/TabMenu'
import styles from './ForYou.module.css'
import { OriginTag, VerdictTag } from './tags'

export interface TodoRowProps {
  todo: Todo
  today: string
  onUpdate(id: string, patch: TodoPatch): Promise<unknown>
  onClose(id: string): Promise<unknown>
  onReopen(id: string): Promise<unknown>
  onUndo(eventId: string): Promise<unknown>
  onOpenSource(id: string): Promise<unknown>
  /** Dismisses an open follow-up: it moves to Done this week, marked dismissed, and its check reopens it. */
  onDismiss(id: string): Promise<unknown>
  /** Deletes it (soft); the tab offers Undo. */
  onDelete(id: string): Promise<unknown>
  /** The live task groups, which Move to offers. */
  groups: TaskGroup[]
  /** Moves it into a live group, or out of any with null. */
  onMove(id: string, groupId: string | null): Promise<unknown>
  /** Makes a group of that name and moves it there. */
  onNewGroup(id: string, name: string): Promise<unknown>
  /** The title of the session it was sent to, while Orbit still lists it; null otherwise. */
  runTitle(runId: string): string | null
  /** Opens a session's thread in Orbit: the one it was sent to, or the one it came from. */
  onOpenRun(runId: string): void
  /** Puts its text in the tab's prompt box, to start a session on it; no play button without it. */
  onStart?(text: string): void
  /** Makes it draggable (useTaskDrag); it drags only while no field in it is open. */
  drag?: HTMLAttributes<HTMLElement>
  /** Makes it a drop target (useTaskDrag), lit while a dragged task held over it would be taken. */
  drop?: DropSpot
  /** Leaves the session it came from out of the row: its section already names it (the Checks section's session heads). */
  hideSource?: boolean
}

/**
 * A kind in words: where it lists, as a row's Move to entry names it (`place`), and what the task is, as a waiting
 * suggestion names it (`phrase`).
 */
export const KIND_WORDS: Record<TodoKind, { place: string; phrase: string }> = {
  yours: { place: 'Yours', phrase: 'yours' },
  agent: { place: 'Agent backlog', phrase: 'an agent task' },
  check: { place: 'Checks', phrase: 'a check' },
}

/**
 * One follow-up on one line: a check that closes it (or reopens it from Done this week), on an open Auto task an X beside
 * it that dismisses it (ignored, not done), its text (click to edit in place: Enter or leaving the field saves, Escape
 * cancels), then its due day (click to set, change or clear it), where it
 * came from when a session left it, a quiet "by Tasks" with Undo when Tasks made the latest change, on an
 * open task a play button that puts its text in the prompt box (shown on the row's hover or focus, like More), and
 * a More menu (Move to, Move to Yours, Agent backlog or Checks for the kinds it is not, Dismiss and Delete while open,
 * Delete once closed) that also opens at the pointer on a
 * right-click. Move to turns the menu into its groups, New group... (a name field under the row) and No group. Tags
 * follow the text: Auto or Manual, an Auto task's current screen verdict, and Sent with the session it went to. An
 * open task drags onto another task, a group or a list to group it (useTaskDrag), through `drag` and `drop`.
 */
export function TodoRow({
  todo,
  today,
  onUpdate,
  onClose,
  onReopen,
  onUndo,
  onOpenSource,
  onDismiss,
  onDelete,
  groups,
  onMove,
  onNewGroup,
  runTitle,
  onOpenRun,
  onStart,
  drag,
  drop,
  hideSource = false,
}: TodoRowProps) {
  const { run, busy, error } = useAction()
  const edit = useInlineEdit(todo.text, (text) => void run(() => onUpdate(todo.id, { text })))
  const naming = useInlineEdit('', (name) => void run(() => onNewGroup(todo.id, name)))
  const [pointerMenu, setPointerMenu] = useState<{ x: number; y: number } | null>(null)
  const more = useDropdown<HTMLButtonElement>()
  // The menu shows Move to's choices once it is picked, until the menu closes.
  const [moving, setMoving] = useState(false)
  const open = todo.state === 'open'
  const overdue = open && todo.dueOn !== null && todo.dueOn < today

  const actions: MenuItem[] = moving
    ? [
        ...groups.map((g) => ({ label: g.name, selected: todo.groupId === g.id, onSelect: () => void run(() => onMove(todo.id, g.id)) })),
        { label: 'New group...', selected: false, onSelect: naming.begin },
        { label: 'No group', selected: todo.groupId === null, onSelect: () => void run(() => onMove(todo.id, null)) },
      ]
    : [
        // Picking Move to closes the menu (MenuList closes before it runs the item), so it opens again on the groups.
        ...(open ? [{ label: 'Move to', onSelect: () => reopenMoving() }] : []),
        ...(open
          ? TODO_KINDS.filter((k) => k !== todo.kind).map((k) => ({
              label: `Move to ${KIND_WORDS[k].place}`,
              onSelect: () => void run(() => onUpdate(todo.id, { kind: k })),
            }))
          : []),
        ...(open ? [{ label: 'Dismiss', onSelect: () => void run(() => onDismiss(todo.id)) }] : []),
        { label: 'Delete', onSelect: () => void run(() => onDelete(todo.id)) },
      ]
  const menuLabel = moving ? `Move ${todo.text} to` : `Actions for ${todo.text}`
  const reopenMoving = () => {
    setMoving(true)
    if (pointerMenu) setPointerMenu({ ...pointerMenu })
    else more.setOpen(true)
  }
  // However the menu closes (a pick, Escape, a click outside), the next open starts on the actions again.
  useEffect(() => {
    if (!more.open && !pointerMenu) setMoving(false)
  }, [more.open, pointerMenu])

  // A right-click opens the row's menu at the pointer (under the row's start, from the keyboard's menu key); the text
  // editor keeps the native menu for copy and paste.
  const onContextMenu = (e: MouseEvent<HTMLLIElement>) => {
    if ((e.target as HTMLElement).closest('input')) return
    e.preventDefault()
    const box = e.currentTarget.getBoundingClientRect()
    const fromKeyboard = e.clientX === 0 && e.clientY === 0
    setPointerMenu({ x: fromKeyboard ? box.left : e.clientX, y: fromKeyboard ? box.bottom : e.clientY })
  }

  // A field being typed in keeps its own text selection: the row neither drags nor answers a drag that starts in the
  // field (text dragged out of it) while one is open.
  const typing = edit.editing || naming.editing
  return (
    <li
      {...drop?.props}
      {...(typing ? undefined : drag)}
      draggable={drag !== undefined && !typing}
      className={drop?.active ? `${styles.row} ${boardStyles.dropSpace}` : styles.row}
      aria-label={todo.text}
      data-state={todo.state}
      data-land-key={todo.id}
      onContextMenu={onContextMenu}
    >
      <div className={styles.line}>
        <span className={styles.checks}>
          <DoneCheck
            title={todo.text}
            done={!open}
            icon={open ? <Circle /> : <CircleCheck />}
            tooltip={open ? 'Done' : 'Reopen'}
            label={`${open ? 'Close' : 'Reopen'} ${todo.text}`}
            className={open ? styles.check : undefined}
            onToggle={() => void run(() => (open ? onClose(todo.id) : onReopen(todo.id)))}
          />
          {open && todo.origin === 'session' && (
            <HoverTooltip content="Dismiss" focusable={false}>
              <Button
                hierarchy="ghost"
                size="xs"
                iconOnly
                startIcon={<X />}
                className={styles.dismiss}
                aria-label={`Dismiss ${todo.text}`}
                disabled={busy}
                onClick={() => void run(() => onDismiss(todo.id))}
              />
            </HoverTooltip>
          )}
        </span>
        {!edit.editing ? (
          <button type="button" className={styles.text} aria-label={`Edit ${todo.text}`} title={todo.text} disabled={busy} onClick={edit.begin}>
            <Text variant="body-md" as="span" tone={open ? 'primary' : 'tertiary'} className={styles.textLine}>
              {todo.text}
            </Text>
          </button>
        ) : (
          <Input size="sm" className={styles.edit} aria-label="Todo text" {...edit.inputProps} />
        )}
        <div className={styles.meta}>
          <Tags todo={todo} runTitle={runTitle} onOpenRun={onOpenRun} />
          {todo.state === 'dismissed' && (
            <Text variant="body-xs" tone="tertiary" as="span">
              dismissed
            </Text>
          )}
          {!open && todo.closeWhy && (
            <Text variant="body-xs" tone="tertiary" as="span">
              {todo.closeWhy}
            </Text>
          )}
          {open ? (
            <DueDate todo={todo} today={today} overdue={overdue} onSet={(dueOn) => void run(() => onUpdate(todo.id, { dueOn }))} />
          ) : (
            todo.dueOn && (
              <Text variant="body-sm" as="span" tone="secondary" className={styles.due}>
                {dueLabel(todo.dueOn, today)}
              </Text>
            )
          )}
          {!hideSource && <Source todo={todo} runTitle={runTitle} onOpenRun={onOpenRun} onOpen={() => void run(() => onOpenSource(todo.id))} />}
          {todo.lastEvent?.by === 'for_you' && (
            <span className={styles.byForYou}>
              <Text variant="body-xs" tone="tertiary" as="span">
                by Tasks
              </Text>
              <Button hierarchy="ghost" size="xs" onClick={() => void run(() => onUndo(todo.lastEvent!.id))}>
                Undo
              </Button>
            </span>
          )}
          {open && onStart && (
            <span className={styles.more}>
              <HoverTooltip content="Start a session" focusable={false}>
                <Button
                  hierarchy="ghost"
                  size="xs"
                  iconOnly
                  startIcon={<Play />}
                  className={styles.moreButton}
                  aria-label={`Start a session on ${todo.text}`}
                  onClick={() => onStart(todo.text)}
                />
              </HoverTooltip>
            </span>
          )}
          <MoreMenu text={todo.text} label={menuLabel} items={actions} dropdown={more} className={styles.more} />
        </div>
      </div>
      {naming.editing && (
        <Input
          size="sm"
          className={styles.under}
          aria-label="New group name"
          placeholder="New group name"
          maxLength={GROUP_LABEL_MAX}
          {...naming.inputProps}
        />
      )}
      {pointerMenu && (
        <TabMenu key={menuLabel} x={pointerMenu.x} y={pointerMenu.y} label={menuLabel} items={actions} onClose={() => setPointerMenu(null)} />
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.rowError}>
          {error}
        </Text>
      )}
    </li>
  )
}

/**
 * A quiet "..." button and its menu, named for `text`; a pick or a click outside closes it. A row passes styles.more so
 * it shows on the row's hover or focus (and while its menu is open), always in the tab order and the accessibility tree.
 */
export function MoreMenu({
  text,
  label,
  items,
  dropdown,
  className,
}: {
  text: string
  label: string
  items: MenuItem[]
  dropdown: ReturnType<typeof useDropdown<HTMLButtonElement>>
  className?: string
}) {
  const { open, setOpen, close, rootRef, triggerRef } = dropdown
  return (
    <div ref={rootRef} className={className ? `${dialogStyles.menuRoot} ${className}` : dialogStyles.menuRoot} data-open={open || undefined}>
      {/* The button names itself to keyboard and screen-reader users; the tooltip is for the pointer. */}
      <HoverTooltip content="More" focusable={false}>
        <Button
          ref={triggerRef}
          hierarchy="ghost"
          size="xs"
          iconOnly
          startIcon={<MoreHorizontal />}
          className={styles.moreButton}
          aria-label={`More actions for ${text}`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        />
      </HoverTooltip>
      {/* Keyed by its label, so Move to's choices mount as a new menu that takes focus. */}
      {open && <MenuList key={label} label={label} items={items} onClose={close} className={styles.menu} />}
    </div>
  )
}

/**
 * An open follow-up's due day: its label (Today, Thu, an overdue date in amber) or, with none, a quiet calendar mark.
 * Either opens the native date picker of a hidden date field under it; picking a day sets it, clearing it removes it.
 */
function DueDate({ todo, today, overdue, onSet }: { todo: Todo; today: string; overdue: boolean; onSet(dueOn: string | null): void }) {
  const field = useRef<HTMLInputElement>(null)
  const pick = () => {
    const input = field.current
    if (!input) return
    // showPicker opens the calendar where the browser has it (Electron's Chromium does); where it is missing or refuses,
    // the field takes focus and its own picker key opens it.
    try {
      if (typeof input.showPicker !== 'function') throw new Error('no picker')
      input.showPicker()
    } catch {
      input.focus()
    }
  }
  return (
    <span className={styles.dueSlot}>
      <HoverTooltip content={todo.dueOn ? 'Change the due date' : 'Add a due date'} focusable={false}>
        {todo.dueOn ? (
          <button
            type="button"
            className={`${styles.dueButton} ${overdue ? styles.overdue : styles.due}`}
            aria-label={`Change the due date of ${todo.text}`}
            onClick={pick}
          >
            <Text variant="body-sm" as="span" tone={overdue ? 'inherit' : 'secondary'}>
              {dueLabel(todo.dueOn, today)}
            </Text>
          </button>
        ) : (
          <Button
            hierarchy="ghost"
            size="xs"
            iconOnly
            startIcon={<CalendarPlus />}
            className={styles.addDue}
            aria-label={`Add a due date to ${todo.text}`}
            onClick={pick}
          />
        )}
      </HoverTooltip>
      <input
        ref={field}
        type="date"
        tabIndex={-1}
        className={styles.dueField}
        aria-label={`Due date for ${todo.text}`}
        value={todo.dueOn ?? ''}
        onChange={(e) => {
          const next = e.target.value || null
          if (next !== todo.dueOn) onSet(next)
        }}
      />
    </span>
  )
}

/**
 * Where a follow-up came from when a session left it: the session's host mark and title. A session Orbit ran (while
 * Orbit lists it) opens its thread in Orbit, titled as Orbit shows it; else it opens in its app when it has one, and is
 * plain text when it does not (a terminal session). One Chad added names no source; its due date takes the slot.
 */
export function Source({
  todo,
  runTitle,
  onOpenRun,
  onOpen,
}: {
  todo: Todo
  runTitle(runId: string): string | null
  onOpenRun(runId: string): void
  onOpen(): void
}) {
  const { source } = todo
  if (!source) return null
  const inOrbit = source.runId !== null ? runTitle(source.runId) : null
  const title = inOrbit ?? source.title ?? `${PROVIDER_LABEL[source.provider]} session`
  const body = (
    <>
      <HostBadge provider={source.provider} size={12} />
      <Text variant="body-sm" tone="inherit" as="span" className={styles.sourceTitle}>
        {title}
      </Text>
    </>
  )
  const { runId } = source
  const open = runId !== null && inOrbit !== null ? { hint: 'Open session', go: () => onOpenRun(runId) } : source.opens ? { hint: 'Open in its app', go: onOpen } : null
  return open ? (
    <HoverTooltip content={open.hint} focusable={false}>
      <button type="button" className={`${styles.source} ${styles.sourceLink}`} aria-label={`Open ${title}`} onClick={open.go}>
        {body}
      </button>
    </HoverTooltip>
  ) : (
    <span className={styles.source} title={title}>
      {body}
    </span>
  )
}

/**
 * A task's tags: Auto or Manual; an Auto task's verdict while its screen is current (the reason on hover); and, once
 * sent, Sent (Failed, in the needs-you tint, when that session failed) with the title of the session it went to, which
 * opens that session's thread.
 */
function Tags({ todo, runTitle, onOpenRun }: { todo: Todo; runTitle(runId: string): string | null; onOpenRun(runId: string): void }) {
  const { sent } = todo
  const title = sent ? (runTitle(sent.runId) ?? 'Its session') : null
  return (
    <span className={styles.tags}>
      <OriginTag todo={todo} />
      {todo.origin === 'session' && todo.screen && <VerdictTag screen={todo.screen} />}
      {sent && (
        <>
          <Tag color={sent.failed ? 'warning' : 'default'} className={styles.tag}>
            {sent.failed ? 'Failed' : 'Sent'}
          </Tag>
          <button type="button" className={`${styles.source} ${styles.sourceLink}`} aria-label={`Open ${title}`} title={title ?? undefined} onClick={() => onOpenRun(sent.runId)}>
            <Text variant="body-sm" tone="inherit" as="span" className={styles.sourceTitle}>
              {title}
            </Text>
          </button>
        </>
      )}
    </span>
  )
}
