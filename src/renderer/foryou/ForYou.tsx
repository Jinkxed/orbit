import { SearchButton } from '../search/SearchButton'
import { Button, HStack, Text, VStack } from '@orbit/design-system'
import { Bot, CalendarClock, Circle, CircleCheck, Layers, ListChecks, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { Attachment } from '../../shared/attachments'
import { dueLabel } from '../../shared/dates'
import type { DotBriefingApi } from '../../shared/dotBriefing'
import { errorMessage } from '../../shared/errors'
import { defaultsReadFailed } from '../../shared/extraFolders'
import { plural } from '../../shared/text'
import { checksBySession, kindTodos, NO_SESSION_KEY, type openTaskCounts, sectionTodos, unsentInGroup } from '../../shared/todos'
import type {
  AgentChoice,
  GroupSimilarResult,
  NewTodo,
  OrbitBridge,
  PermissionProfile,
  SendPreview,
  SendRequest,
  SendResult,
  TaskGroup,
  TaskPassRate,
  TaskScreenResult,
  Todo,
  TodoPatch,
  TodoKind,
  TodoSuggestion,
} from '../../shared/types'
import boardStyles from '../board/Board.module.css'
import { ColumnHead } from '../board/status'
import { useFolderList } from '../composer/FolderSet'
import { SessionComposer, type TellShift } from '../composer/SessionComposer'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { useLandOn } from '../state/useFocusFlash'
import type { LandOn } from '../state/useFocusFlash'
import { isTextField } from '../textField'
import styles from './ForYou.module.css'
import { DotBriefing } from './DotBriefing'
import { ReminderRow, type PendingReminder } from './ReminderRow'
import { TaskGroupCard } from './GroupCard'
import { QuickAdd } from './QuickAdd'
import { SendDialog } from './SendDialog'
import { PausedLine } from './PausedLine'
import { Disclosure, KIND_WORDS } from './TaskSections'
import { Source, TodoRow } from './TodoRow'
import { useTaskDrag } from './useTaskDrag'

export interface ForYouProps {
  /** Open follow-ups and those closed lately, as todos.list returns them. */
  todos: Todo[]
  /** Pending reminders from the desktop links reader. Null while the first read is in flight. */
  reminders?: readonly PendingReminder[] | null
  counts: ReturnType<typeof openTaskCounts>
  suggestions: TodoSuggestion[]
  /** The local day (YYYY-MM-DD), from the shell's useToday, so the sections turn at midnight. */
  today: string
  onCreate(input: NewTodo): Promise<unknown>
  onUpdate(id: string, patch: TodoPatch): Promise<unknown>
  onClose(id: string): Promise<unknown>
  onReopen(id: string): Promise<unknown>
  onUndo(eventId: string): Promise<unknown>
  onOpenSource(id: string): Promise<unknown>
  onAccept(suggestionId: string): Promise<unknown>
  onDismiss(suggestionId: string): Promise<unknown>
  /** Dismisses an open follow-up (closes it as dismissed; it can be reopened from Done this week). */
  onDismissTodo(id: string): Promise<unknown>
  /** Deletes a follow-up (soft); resolves to the event id that undo reverses. */
  onDeleteTodo(id: string): Promise<string>
  /** Why the Tasks session's batching is paused, or null while it runs. */
  paused: string | null
  /** Sends a message, with any attached files, to the Tasks session; resolves to its one-line reply. */
  onTell(text: string, images: Attachment[]): Promise<{ reply: string | null }>
  /** Voice dictation in Tell Tasks' box; no mic without it. */
  voice?: Pick<OrbitBridge, 'voice' | 'settings'>
  /** Retry on a paused session. */
  onResume(): Promise<unknown>
  /** The live task groups, oldest first; those with no open task show nowhere (no card, not in Move to). */
  taskGroups: TaskGroup[]
  /** This week's screen pass rate, for the header line. */
  passRate: TaskPassRate
  /** Makes a group of that name, with these tasks in it when given. */
  onCreateGroup(name: string, todoIds?: string[]): Promise<TaskGroup>
  onRenameGroup(id: string, name: string): Promise<unknown>
  onSetGroupFolder(id: string, folder: string | null): Promise<unknown>
  /** Saves a group's extra folders; resolves to the list main kept. */
  onSetGroupExtraFolders(id: string, folders: string[]): Promise<string[]>
  /** Reads the task groups again (the send dialog's Retry). */
  onReloadGroups(): Promise<unknown>
  /** The Tasks default extra folders, which a group with none saved starts on: Tell Tasks' folder chips. */
  extraFolderDefaults(): Promise<string[]>
  /** Saves the Tasks default extra folders; resolves to the list main kept. */
  onSetExtraFolderDefaults(folders: string[]): Promise<string[]>
  /** Dissolves a group; resolves to the batch id onUndoBatch reverses. */
  onDissolveGroup(id: string): Promise<string>
  onMove(todoId: string, groupId: string | null): Promise<unknown>
  /** Groups the open tasks of one kind in no group (the head's button groups Yours, the Agent backlog's its own). */
  onGroupSimilar(kind: TodoKind): Promise<GroupSimilarResult>
  onUndoBatch(batchId: string): Promise<unknown>
  onScreen(groupId: string): Promise<Record<string, TaskScreenResult>>
  onPreviewSend(groupId: string): Promise<SendPreview>
  onSend(req: SendRequest): Promise<SendResult>
  /** What a send starts sessions with: Home's new-session choice and its remembered permission. */
  sendChoice: AgentChoice
  readPermission(): Promise<PermissionProfile>
  /** Home's prompt box's remembered folder, the send dialog's default after the group's own and its tasks' folders. */
  readFolder(): Promise<string | null>
  /** Recent working folders and the native folder dialog, as Home's prompt box has them. */
  folders(): Promise<string[]>
  chooseFolder(): Promise<string | null>
  /** Tell Tasks' Add to a shift (its mode's `shift`); not offered without it. */
  shift?: TellShift
  /** The title of a run a task was sent to, while Orbit lists it; null otherwise. */
  runTitle(runId: string): string | null
  /** Opens a run's thread. */
  onOpenRun(runId: string): void
  /** Offers a reviewed briefing to the connected ChatGPT dot. */
  briefing?: DotBriefingApi
  /** Puts a task's text in the tab's prompt box, to start a session on it. */
  onStartTask(text: string): void
  /** Switches to Home with this Home group's card in view. */
  onOpenOnHome(boardGroupId: string): void
  /** A task to land on (a search result picked, by its id): Done this week opens when it is there, then it flashes. */
  focus?: LandOn | null
  /** The landing was handled, so a later return to the tab does not repeat it. */
  onFocused?(): void
}

/**
 * Tasks leads with quick add and the personal list. Groups sit alongside it when space permits.
 * The Yours tasks in no group: Due (due today or overdue, oldest first), Open (newest first), Suggested (only while
 * Tasks has proposals waiting) and Done this week (collapsed; reopen from there; tasks of any kind), then the Agent
 * backlog (agent tasks and their groups, with Group similar) and Checks (open checks under the session that left them,
 * a "No session" group last), both collapsed and shown only while they have tasks, and Tell Tasks at the bottom. Which section a follow-up
 * sits in follows the local day, which turns at midnight without a new list. After a delete, Group similar or a dissolve,
 * one line at the top of the list names what happened, with Undo when it can be reversed, for NOTICE_MS; a newer one
 * replaces it. An open task drags onto another to make a group of the two (its name opens for editing), onto a group
 * to join it, or onto Open to leave its group (useTaskDrag).
 */
export function ForYou({
  todos,
  reminders,
  counts,
  suggestions,
  today,
  onCreate,
  onUpdate,
  onClose,
  onReopen,
  onUndo,
  onOpenSource,
  onAccept,
  onDismiss,
  onDismissTodo,
  onDeleteTodo,
  paused,
  onTell,
  voice,
  onResume,
  taskGroups,
  passRate,
  onCreateGroup,
  onRenameGroup,
  onSetGroupFolder,
  onSetGroupExtraFolders,
  onReloadGroups,
  extraFolderDefaults,
  onSetExtraFolderDefaults,
  onDissolveGroup,
  onMove,
  onGroupSimilar,
  onUndoBatch,
  onScreen,
  onPreviewSend,
  onSend,
  sendChoice,
  readPermission,
  readFolder,
  folders,
  chooseFolder,
  shift,
  runTitle,
  onOpenRun,
  briefing,
  onStartTask,
  onOpenOnHome,
  focus = null,
  onFocused,
}: ForYouProps) {
  const [unfolded, setUnfolded] = useState<ReadonlySet<Fold>>(() => new Set())
  const tellFolders = useTellFolders(extraFolderDefaults, onSetExtraFolderDefaults)
  // A group with no open task is out of sight: no card, and not offered by Move to.
  const liveGroups = useMemo(() => taskGroups.filter((g) => g.openCount > 0), [taskGroups])
  // Tasks in a group show only in its card; the sections list the rest (Done this week keeps every closed one). A task
  // whose group has no card here (the groups not loaded yet, or read before it) lists as ungrouped, so it never vanishes.
  const carded = useMemo(() => new Set(liveGroups.map((g) => g.id)), [liveGroups])
  const shownGroup = (t: Todo) => (t.state === 'open' && t.groupId !== null && carded.has(t.groupId) ? t.groupId : null)
  const ungrouped = useMemo(() => todos.filter((t) => shownGroup(t) === null), [todos, carded]) // eslint-disable-line react-hooks/exhaustive-deps
  const { due, open: rest, done } = useMemo(() => sectionTodos(ungrouped, today), [ungrouped, today])
  const cards = useMemo(
    () => liveGroups.map((group) => ({ group, open: todos.filter((t) => t.groupId === group.id && t.state === 'open') })),
    [liveGroups, todos],
  )
  // A group holds one kind (TaskGroup.kind), so its card lists in that kind's section, and a task's Move to offers only the
  // groups of its own kind.
  const byKind = useMemo(() => {
    const of = (kind: TodoKind) => {
      const kindCards = cards.filter((c) => (c.group.kind ?? 'yours') === kind)
      return { cards: kindCards, groups: kindCards.map((c) => c.group) }
    }
    return { yours: of('yours'), agent: of('agent'), check: of('check') }
  }, [cards])
  // A task landed on in a collapsed section opens it, drawn open at once (so the landing finds the row) and kept open after.
  const landed = focus === null ? undefined : todos.find((t) => t.id === focus.key)
  const landedGroup = focus?.key.startsWith('task:') ? liveGroups.find((g) => g.id === focus.key.slice('task:'.length)) : undefined
  const groupFold = landedGroup?.kind === 'agent' || landedGroup?.kind === 'check' ? landedGroup.kind : null
  const landsIn: Fold | null = !landed
    ? groupFold
    : done.some((t) => t.id === landed.id)
      ? 'done'
      : landed.state === 'open' && landed.kind !== 'yours'
        ? landed.kind
        : null
  useEffect(() => {
    if (landsIn) setUnfolded((s) => (s.has(landsIn) ? s : new Set(s).add(landsIn)))
  }, [landsIn])
  /** A collapsed section's state: open once its head opened it, or while a task in it is landed on. */
  const fold = (section: Fold) => {
    const expanded = unfolded.has(section) || landsIn === section
    const onToggle = () =>
      setUnfolded((s) => {
        const next = new Set(s)
        if (expanded) next.delete(section)
        else next.add(section)
        return next
      })
    return { expanded, onToggle }
  }
  const agentFold = fold('agent')
  const checkFold = fold('check')
  const agentLoose = useMemo(() => agentFold.expanded ? kindTodos(ungrouped, 'agent') : [], [ungrouped, agentFold.expanded])
  const checkGroups = useMemo(() => checkFold.expanded ? checksBySession(ungrouped) : [], [ungrouped, checkFold.expanded])
  const [sending, setSending] = useState<string | null>(null)
  const sendingGroup = taskGroups.find((g) => g.id === sending)
  const waiting = suggestions.filter((s) => s.state === 'pending')
  const quickRef = useRef<HTMLInputElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  // Tasks are read at launch. A reminder landing can wait for its own read.
  const reminderNow = reminders?.length ? Date.now() : 0
  const waitingForReminder = focus?.key.startsWith('reminder:') && !reminders?.some(row => 'reminder:' + row.id === focus.key)
  useLandOn(pageRef, focus, !waitingForReminder, () => {
    // Search can land on this same page without remounting it. Keep type-to-add ready.
    pageRef.current?.focus({ preventScroll: true })
    onFocused?.()
  })
  const [notice, setNotice] = useState<Notice | null>(null)
  const noticeKey = useRef(0)
  const say = (text: string, onUndo?: () => Promise<unknown>) => setNotice({ key: ++noticeKey.current, text, onUndo })

  // The line lasts NOTICE_MS; a newer one replaces it and starts its own wait.
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])

  // Dragging a task onto another groups them, onto a group adds it, onto Open takes it out of its group. A drop's
  // failure shows at the top of the list; a group a drop made opens its name.
  const dropAction = useAction()
  const [naming, setNaming] = useState<string | null>(null)
  const drag = useTaskDrag({ shownGroup, createGroup: onCreateGroup, move: onMove, run: dropAction.run, onGrouped: (g) => setNaming(g.id) })
  // A group a drop made that the groups, once read, show no card for (its tasks closed or moved meanwhile) is named no
  // more, so a later card for it (an undo) never opens its field out of the blue.
  useEffect(() => {
    if (naming !== null && !carded.has(naming) && taskGroups.some((g) => g.id === naming)) setNaming(null)
  }, [naming, carded, taskGroups])

  const deleteTodo = async (t: Todo) => {
    const eventId = await onDeleteTodo(t.id)
    say(`Deleted "${t.text}".`, () => onUndo(eventId))
  }

  // Arriving here (the tab click left focus on the tab) the page takes focus, so typing starts a todo at once. Never
  // away from a field someone is typing in or an open dialog or menu.
  useEffect(() => {
    if (isTextField(document.activeElement) ||document.querySelector('[role="dialog"], [role="menu"]')) return
    pageRef.current?.focus({ preventScroll: true })
  }, [])

  // Typing on the page itself (or a row, which takes no focus of its own) starts a new follow-up: focus moves before
  // the key's character lands, so the typed letter begins it. Fields, buttons and menus keep their own keys.
  const typeToAdd = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return
    const target = e.target as HTMLElement
    if (target === e.currentTarget || (target.tagName === 'LI' && !target.isContentEditable)) quickRef.current?.focus()
  }

  const groupedSay = (result: GroupSimilarResult) => {
    const { batchId } = result
    say(groupedText(result), batchId ? () => onUndoBatch(batchId) : undefined)
  }

  const groupCard = (c: (typeof cards)[number]) => (
    <TaskGroupCard
      key={c.group.id}
      group={c.group}
      today={today}
      open={c.open}
      row={row}
      onRename={onRenameGroup}
      onDissolve={dissolve}
      onScreenAndSend={(g) => setSending(g.id)}
      onOpenOnHome={onOpenOnHome}
      drop={drag.group(c.group)}
      naming={naming === c.group.id}
      onNamed={() => setNaming(null)}
    />
  )

  const dissolve = async (group: TaskGroup) => {
    const batchId = await onDissolveGroup(group.id)
    say(`Dissolved "${group.name}".`, () => onUndoBatch(batchId))
  }

  const row = (t: Todo, hideSource = false) => {
    // Only an open task drags or takes a drop; Done this week's rows do neither.
    const open = t.state === 'open'
    return (
      <TodoRow
        key={t.id}
        todo={t}
        drag={open ? drag.source(t) : undefined}
        drop={open && shownGroup(t) === null ? drag.item(t) : undefined}
        groups={byKind[t.kind].groups}
        onMove={onMove}
        onNewGroup={(id, name) => onCreateGroup(name, [id])}
        runTitle={runTitle}
        onOpenRun={onOpenRun}
        onStart={onStartTask}
        today={today}
        onUpdate={onUpdate}
        onClose={onClose}
        onReopen={onReopen}
        onUndo={onUndo}
        onOpenSource={onOpenSource}
        onDismiss={onDismissTodo}
        onDelete={() => deleteTodo(t)}
        hideSource={hideSource}
      />
    )
  }

  return (
    // The page takes focus on arrival or when clicked (tabIndex -1, never in the tab order) so its typing reaches
    // typeToAdd.
    <div ref={pageRef} className={`${styles.page} ${styles.tasks}`} tabIndex={-1} onKeyDown={typeToAdd}>
      <div className={styles.head}>
        <Text variant="heading-h3" as="h1">
          Tasks
        </Text>
        <SearchButton scope="tasks" />
        {briefing && <DotBriefing api={briefing} onOpenRun={onOpenRun} />}
        {passRate.screened > 0 && (
          <Text variant="body-sm" tone="tertiary" as="span" className={styles.passRate}>
            Screened this week: {passRate.ready} of {passRate.screened} ready
          </Text>
        )}
        <GroupSimilar onGroupSimilar={() => onGroupSimilar('yours')} onDone={groupedSay} />
      </div>
      {paused !== null && <PausedLine reason={paused} onResume={onResume} />}
      <QuickAdd onCreate={onCreate} inputRef={quickRef} />
      {dropAction.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.notice}>
          {dropAction.error}
        </Text>
      )}
      {notice && <UndoLine key={notice.key} text={notice.text} onUndo={notice.onUndo} onDone={() => setNotice(null)} />}
      {sendingGroup && (
        <SendDialog
          key={sendingGroup.id}
          group={sendingGroup}
          todos={unsentInGroup(todos, sendingGroup.id)}
          choice={sendChoice}
          readPermission={readPermission}
          readFolder={readFolder}
          onScreen={onScreen}
          onPreview={onPreviewSend}
          onSend={onSend}
          onUpdate={onUpdate}
          onSetFolder={onSetGroupFolder}
          onSetExtraFolders={onSetGroupExtraFolders}
          onReloadGroups={onReloadGroups}
          folders={folders}
          chooseFolder={chooseFolder}
          onClose={() => setSending(null)}
        />
      )}
      <VStack gap="padding-xl" className={styles.workspace}>
        <VStack gap="padding-xl">
          {due.length > 0 && (
            <Section label="Due" icon={<CalendarClock size={14} aria-hidden className={styles.dueIcon} />} count={due.length}>
              {due.map((t) => row(t))}
            </Section>
          )}
          <Section label="Open" drop={drag.section('open')} icon={<Circle size={14} aria-hidden className={styles.openIcon} />} count={rest.length}>
            {rest.length > 0 ? (
              rest.map((t) => row(t))
            ) : (
              <li className={styles.empty}>
                <Text variant="body-sm" tone="tertiary">
                  {byKind.yours.cards.length ? 'No ungrouped tasks.' : due.length ? 'Nothing else open.' : 'No open tasks.'}
                </Text>
              </li>
            )}
          </Section>
        </VStack>
        {byKind.yours.cards.length > 0 && (
          <VStack gap="padding-md" className={styles.groups}>
            <ColumnHead icon={<Layers size={14} aria-hidden />} label="Groups" count={byKind.yours.cards.length} />
            <VStack as="ul" gap="padding-md" aria-label="Task groups">
              {byKind.yours.cards.map(groupCard)}
            </VStack>
          </VStack>
        )}
        <VStack gap="padding-xl" className={styles.other}>
          {!!reminders?.length && (
            <Section label="Reminders" icon={<CalendarClock size={14} aria-hidden />} count={reminders.length}>
              {reminders.map((reminder) => <ReminderRow key={reminder.id} reminder={reminder} now={reminderNow} />)}
            </Section>
          )}
          {waiting.length > 0 && (
            <Section label="Suggested" icon={<Sparkles size={14} aria-hidden className={styles.suggestIcon} />} count={waiting.length}>
              {waiting.map((s) => (
                <SuggestionRow key={s.id} suggestion={s} todos={todos} today={today} onAccept={onAccept} onDismiss={onDismiss} />
              ))}
            </Section>
          )}
          {done.length > 0 && (
            <Disclosure
              label="Done this week"
              icon={<CircleCheck size={14} aria-hidden className={styles.doneIcon} />}
              count={done.length}
              {...fold('done')}
            >
              {() => <ul className={styles.rows}>{done.map((t) => row(t))}</ul>}
            </Disclosure>
          )}
          {counts.agent > 0 && (
            <Disclosure
              label={KIND_WORDS.agent.place}
              icon={<Bot size={14} aria-hidden className={styles.openIcon} />}
              count={counts.agent}
              {...agentFold}
            >
              {() => (
                <>
                  <div className={styles.tools}>
                    <GroupSimilar onGroupSimilar={() => onGroupSimilar('agent')} onDone={groupedSay} />
                  </div>
                  {byKind.agent.cards.length > 0 && (
                    <VStack as="ul" gap="padding-xl" aria-label="Agent task groups">
                      {byKind.agent.cards.map(groupCard)}
                    </VStack>
                  )}
                  {agentLoose.length > 0 && <ul className={styles.rows}>{agentLoose.map((t) => row(t))}</ul>}
                </>
              )}
            </Disclosure>
          )}
          {counts.check > 0 && (
            <Disclosure
              label={KIND_WORDS.check.place}
              icon={<ListChecks size={14} aria-hidden className={styles.openIcon} />}
              count={counts.check}
              {...checkFold}
            >
              {() => (
                <>
                  {byKind.check.cards.length > 0 && (
                    <VStack as="ul" gap="padding-xl" aria-label="Check groups">
                      {byKind.check.cards.map(groupCard)}
                    </VStack>
                  )}
                  {checkGroups.map((g) => (
                    <ul key={g.key} className={styles.rows} aria-label={g.title ?? (g.source ? 'Session' : 'No session')}>
                      <li className={styles.sessionHead}>
                        {g.key === NO_SESSION_KEY ? (
                          <Text variant="body-sm" tone="tertiary" as="span">
                            No session
                          </Text>
                        ) : (
                          <Source
                            todo={g.checks[0]!}
                            runTitle={runTitle}
                            onOpenRun={onOpenRun}
                            onOpen={() => void dropAction.run(() => onOpenSource(g.checks[0]!.id))}
                          />
                        )}
                      </li>
                      {g.checks.map((t) => row(t, true))}
                    </ul>
                  ))}
                </>
              )}
            </Disclosure>
          )}
        </VStack>
      </VStack>
      <div role="group" aria-label="Tell Tasks" className={styles.tell}>
        {tellFolders.error && (
          <HStack gap="gap-md" align="center" role="alert">
            <Text variant="body-sm" tone="system-destructive">
              {tellFolders.error}
            </Text>
            <Button hierarchy="ghost" size="xs" onClick={tellFolders.retry}>
              Retry
            </Button>
          </HStack>
        )}
        <SessionComposer
          mode={{
            kind: 'tell',
            onTell,
            extraFolders: tellFolders.list,
            onSetExtraFolders: tellFolders.save,
            folders,
            chooseFolder,
            shift,
          }}
          placeholder="Tell Tasks..."
          voice={voice}
        />
      </div>
    </div>
  )
}

/**
 * Tell Tasks' folder chips, the Tasks default extra folders: read once on mount, then the list main kept after each
 * save. `list` is null while they are being read, so no edit can save a list that drops the saved ones. A failed read
 * means the saved value is unreadable, so nothing is left to keep: `error` says why and stays, with Retry, and the
 * list is empty and editable, so Chad can set a new one; the first save replaces the unreadable value with exactly what
 * he picked and ends the error.
 */
function useTellFolders(read: () => Promise<string[]>, write: (folders: string[]) => Promise<string[]>) {
  const { list, error, retry, set } = useFolderList(read)
  return {
    list,
    error: error && defaultsReadFailed(error),
    retry,
    save: async (folders: string[]) => set(await write(folders)),
  }
}

/** How long the line after a change stays, with its Undo. */
const NOTICE_MS = 8000

/** The line after a change: what happened, and how to reverse it when it can be. */
interface Notice {
  /** New for each change, so a newer line replaces the last one whole. */
  key: number
  text: string
  onUndo: (() => Promise<unknown>) | undefined
}

/**
 * A quiet line after a change: what happened, and Undo, which reverses it and ends the line (a failure shows here).
 * Without onUndo (nothing to reverse) it is the words alone.
 */
function UndoLine({ text, onUndo, onDone }: { text: string; onUndo?: (() => Promise<unknown>) | undefined; onDone(): void }) {
  const { run, error } = useAction()
  return (
    <div role="status" className={styles.notice}>
      <Text variant="body-sm" tone="secondary" as="span">
        {text}
      </Text>
      {onUndo && (
        <Button hierarchy="ghost" size="xs" onClick={() => void run(onUndo).then((ok) => ok && onDone())}>
          Undo
        </Button>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" as="span" role="alert">
          {error}
        </Text>
      )}
    </div>
  )
}

/** The page's collapsed sections: Done this week, the Agent backlog and Checks. */
type Fold = 'done' | Exclude<TodoKind, 'yours'>

/**
 * A titled list on the page: an icon, the name and a count over a hairline, like a board column's head. With `drop` (Open),
 * a task dragged from a group onto it leaves the group (useTaskDrag). The Shifts page lists its sections with it too.
 */
export function Section({
  label,
  icon,
  count,
  drop,
  children,
}: {
  label: string
  icon: ReactNode
  count: number
  drop?: DropSpot
  children: ReactNode
}) {
  return (
    <section {...drop?.props} aria-label={label} className={drop?.active ? `${styles.section} ${boardStyles.dropSpace}` : styles.section}>
      <ColumnHead icon={icon} label={label} count={count} />
      <ul className={styles.rows}>{children}</ul>
    </section>
  )
}

/** What a waiting suggestion would do, in words, naming the follow-ups it acts on. */
function describe(s: TodoSuggestion, todos: Todo[], today: string): string {
  const name = (id: string) => `"${todos.find((t) => t.id === id)?.text ?? 'a follow-up'}"`
  const due = (day: string) => `due ${dueLabel(day, today).toLowerCase()}`
  const { op } = s
  switch (op.op) {
    case 'add':
      // An add stored before kinds existed has none: it is Yours.
      return `Add "${op.text}" as ${KIND_WORDS[op.kind ?? 'yours'].phrase}${op.due ? `, ${due(op.due)}` : ''}`
    case 'close':
      return `Close ${name(op.id)}: ${op.why}`
    case 'merge':
      return `Merge ${op.drop.length} into ${name(op.keep)}`
    case 'edit': {
      const changes = [
        op.text !== undefined ? `to "${op.text}"` : null,
        op.due !== undefined ? (op.due ? due(op.due) : 'with no due day') : null,
        op.kind !== undefined ? `as ${KIND_WORDS[op.kind].phrase}` : null,
      ].filter(Boolean)
      return [`Edit ${name(op.id)}`, changes.join(', ')].filter(Boolean).join(' ')
    }
  }
}

/** One proposal waiting on Chad, in words, with Accept and Dismiss. */
function SuggestionRow({
  suggestion,
  todos,
  today,
  onAccept,
  onDismiss,
}: {
  suggestion: TodoSuggestion
  todos: Todo[]
  today: string
  onAccept(id: string): Promise<unknown>
  onDismiss(id: string): Promise<unknown>
}) {
  // One action at a time; the buttons stay enabled (a disabled ghost fills grey) and run() refuses a second click.
  const { run, error } = useAction()
  const text = describe(suggestion, todos, today)
  return (
    <li className={styles.row} aria-label={text}>
      <div className={styles.line}>
        <Text variant="body-sm" as="span" className={styles.suggestion}>
          {text}
        </Text>
        <div className={styles.meta}>
          <Button hierarchy="secondary" size="xs" onClick={() => void run(() => onAccept(suggestion.id))}>
            Accept
          </Button>
          <Button hierarchy="ghost" size="xs" onClick={() => void run(() => onDismiss(suggestion.id))}>
            Dismiss
          </Button>
        </div>
      </div>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.rowError}>
          {error}
        </Text>
      )}
    </li>
  )
}

/** What Group similar did, in words, and how many it looked at when it could not look at every task. */
function groupedText({ batchId, created, joined, considered, total }: GroupSimilarResult): string {
  const made = created > 0 ? `Made ${plural(created, 'group', 'groups')}, added` : 'Added'
  const did = batchId ? `${made} ${plural(joined, 'task', 'tasks')}.` : 'Nothing to group.'
  return total > considered ? `${did} Looked at the ${considered} newest.` : did
}

/** The head's Group similar: "Grouping..." while it runs, and why it failed beside it (housekeeping off, say). */
function GroupSimilar({ onGroupSimilar, onDone }: { onGroupSimilar(): Promise<GroupSimilarResult>; onDone(result: GroupSimilarResult): void }) {
  const { run, busy, error } = useAction()
  return (
    <div className={styles.groupSimilar}>
      {error && (
        <Text variant="body-sm" tone="system-destructive" as="span" role="alert">
          {error}
        </Text>
      )}
      <Button hierarchy="secondary" size="sm" onClick={() => void run(async () => onDone(await onGroupSimilar()))}>
        {busy ? 'Grouping...' : 'Group similar'}
      </Button>
    </div>
  )
}
