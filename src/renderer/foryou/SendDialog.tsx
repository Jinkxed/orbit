import { Button, HStack, InputControlItem, Tag, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useEffect, useMemo, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import { agentLabel } from '../../shared/models'
import { plural } from '../../shared/text'
import type {
  AgentChoice,
  PermissionProfile,
  SendPreview,
  SendPreviewRow,
  SendRequest,
  SendResult,
  TaskGroup,
  TaskScreen,
  TaskScreenResult,
  Todo,
  TodoPatch,
} from '../../shared/types'
import { folderName } from '../board/folders'
import { FolderPicker } from '../composer/FolderPicker'
import { FolderSet, NO_FOLDERS, useExtraFolders } from '../composer/FolderSet'
import { PROVIDER_LABEL } from '../composer/send'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { useAction } from '../state/useAction'
import { useModels } from '../state/useModels'
import styles from './SendDialog.module.css'
import { OriginTag, VerdictTag } from './tags'

export interface SendDialogProps {
  group: TaskGroup
  /** The group's open tasks not yet sent, kept current while the dialog is open (their screens land live). */
  todos: Todo[]
  /** What Home's prompt box starts a new session with (startingChoice of the preferred agent). */
  choice: AgentChoice
  /** The remembered composer permission, else auto; a failed read shows in the dialog and keeps Send off. */
  readPermission(): Promise<PermissionProfile>
  /** Home's prompt box's remembered folder; null when none. */
  readFolder(): Promise<string | null>
  /** Screens the group's Auto tasks with no screen of their current text; each verdict also lands on its todo live. */
  onScreen(groupId: string): Promise<Record<string, TaskScreenResult>>
  onPreview(groupId: string): Promise<SendPreview>
  onSend(req: SendRequest): Promise<SendResult>
  /** Use rewrite: replaces the task's text. */
  onUpdate(id: string, patch: TodoPatch): Promise<unknown>
  /** Saves the group's folder, picked here. */
  onSetFolder(groupId: string, folder: string | null): Promise<unknown>
  /** Recent working folders, newest first, as Home's prompt box lists them. */
  folders(): Promise<string[]>
  /** Saves the group's extra folders; resolves to the list main kept, rejects with the message to show. */
  onSetExtraFolders(groupId: string, folders: string[]): Promise<string[]>
  /** Reads the task groups again: Retry after the Tasks default extra folders, a group's when it has none, failed to read. */
  onReloadGroups(): Promise<unknown>
  /** The native folder dialog; null when cancelled. */
  chooseFolder(): Promise<string | null>
  onClose(): void
}

/** A row's screen as the dialog shows it: screening, a verdict, Chad's rewrite, or why it has none. */
type RowScreen = { kind: 'screening' } | { kind: 'verdict'; result: TaskScreen } | { kind: 'error'; error: string } | { kind: 'rewritten' }

/** A task as of one text: screens, call results and Chad's ticks hold for that text only, so an edit starts it over. */
const textKey = (t: Pick<Todo, 'id' | 'text'>) => `${t.id}\u0000${t.text}`

/** Tasks that use the group's folder: no live source folder of their own. */
const usesGroupFolder = (row: SendPreviewRow | undefined) => !row || (row.folderState !== 'source' && row.folderState !== 'worktree-root')

/** The folder most of the rows came from (their own folder); a tie goes to the one listed first. */
function commonFolder(rows: SendPreviewRow[]): string | null {
  const counts = new Map<string, number>()
  for (const r of rows) if (r.folder && !usesGroupFolder(r)) counts.set(r.folder, (counts.get(r.folder) ?? 0) + 1)
  let best: string | null = null
  for (const [folder, n] of counts) if (best === null || n > counts.get(best)!) best = folder
  return best
}

/**
 * Screen and send for one task group. On open it screens the group's Auto tasks with no screen of their current text
 * (rows read "Screening..." until their verdicts land, each as it lands) and reads where each task would run. A task
 * whose text changes while the dialog is open (an edit, here or elsewhere) is screened again, once per text. Manual
 * tasks start ticked; Auto ones only when Ready; one not screened shows why and starts unticked. Chad can tick
 * anything; his tick holds for the text he saw. Use rewrite takes a Needs detail rewrite as the task's text and ticks
 * it. The agent is Home's default (not changeable here). A folder picker for the group shows when a task needs it,
 * starting on the group's folder, else the folder most of its tasks run in, else Home's remembered folder, else the
 * newest recent one. Send N sessions waits while a ticked task is still screening or cannot run, then starts one
 * session per ticked task; tasks that fail are named with why and the dialog stays open; when every one started it
 * closes.
 */
export function SendDialog({
  group,
  todos,
  choice,
  readPermission,
  readFolder,
  onScreen,
  onPreview,
  onSend,
  onUpdate,
  onSetFolder,
  onSetExtraFolders,
  onReloadGroups,
  folders,
  chooseFolder,
  onClose,
}: SendDialogProps) {
  // The agent's label follows the catalog: a model discovered later shows its name, not its id.
  useModels()
  const copilot = choice.provider === 'copilot'
  // What each screen call answered, by task and the text it was asked about.
  const [results, setResults] = useState<Record<string, TaskScreenResult>>({})
  // Texts already asked about (or taken as Chad's rewrite), so each text is screened once.
  const asked = useRef(new Set<string>())
  // Rewrites Chad took, by task and the rewritten text: Ready for this send, never screened here.
  const [rewritten, setRewritten] = useState<ReadonlySet<string>>(new Set())
  // Ticks Chad set himself, by task and the text he saw; screens landing later never change these.
  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const [preview, setPreview] = useState<SendPreview | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  // The recent folders and Home's remembered one; null until both are read.
  const [known, setKnown] = useState<{ recent: string[]; remembered: string | null } | null>(null)
  // A folder Chad picked here; until then the default stands.
  const [explicit, setExplicit] = useState<string | null>(null)
  const [permission, setPermission] = useState<PermissionProfile | null>(null)
  const [permissionError, setPermissionError] = useState<string | null>(null)
  // The group's extra folders: the list edited here, else its own (even an emptied one) or the Tasks defaults, as main
  // reads them (TaskGroup.extraFolders). When its list did not read (its own, or the defaults), Send waits until it does
  // or a list is saved.
  const [own, setOwn] = useState<string[] | null>(null)
  const extras = own ?? group.extraFolders
  const extrasError = own === null ? (group.extraFoldersError ?? null) : null
  const [failed, setFailed] = useState<{ todoId: string; text: string; error: string }[]>([])
  // Tasks an earlier send in this dialog already recorded as held, so a retry never records them again.
  const recordedHeld = useRef(new Set<string>())
  const action = useAction()
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Once on open: the preview, the folders and the permission. The dialog mounts per opening.
  useEffect(() => {
    let live = true
    onPreview(group.id).then(
      (p) => live && setPreview(p),
      (err) => live && setPreviewError(errorMessage(err)),
    )
    void Promise.all([folders().catch(() => [] as string[]), readFolder().catch(() => null)]).then(
      ([recent, remembered]) => live && setKnown({ recent, remembered }),
    )
    readPermission().then(
      (p) => live && setPermission(p),
      (err) => live && setPermissionError(`Could not read the permission to send with: ${errorMessage(err)}`),
    )
    return () => {
      live = false
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Screens the Auto tasks whose current text has no screen and was not asked about yet: all of them on open, then any
  // edited while the dialog is open. A call's answers are kept under the texts it was asked about.
  useEffect(() => {
    if (copilot) return
    const wanted = todos.filter((t) => t.origin === 'session' && !t.screen && !asked.current.has(textKey(t)))
    if (wanted.length === 0) return
    const texts = new Map(todos.map((t) => [t.id, t.text]))
    const keys = wanted.map(textKey)
    for (const k of keys) asked.current.add(k)
    onScreen(group.id).then(
      (byId) => {
        if (!mounted.current) return
        setResults((was) => {
          const next = { ...was }
          for (const [id, r] of Object.entries(byId)) {
            const text = texts.get(id)
            if (text !== undefined) next[textKey({ id, text })] = r
          }
          return next
        })
      },
      (err) => {
        if (!mounted.current) return
        const error = `Not screened: ${errorMessage(err)}`
        setResults((was) => ({ ...Object.fromEntries(keys.map((k) => [k, { error }])), ...was }))
      },
    )
  }, [copilot, todos]) // eslint-disable-line react-hooks/exhaustive-deps

  /** An Auto task's screen of its current text: Chad's rewrite, its stored verdict, the call's answer, or screening. */
  const screenOf = (t: Todo): RowScreen | null => {
    if (t.origin !== 'session') return null
    const key = textKey(t)
    if (rewritten.has(key)) return { kind: 'rewritten' }
    if (t.screen) return { kind: 'verdict', result: t.screen }
    const r = results[key]
    if (!r) return copilot ? null : { kind: 'screening' }
    return 'error' in r ? { kind: 'error', error: r.error } : { kind: 'verdict', result: r }
  }
  const rows = todos.map((t) => {
    const screen = screenOf(t)
    const ready = t.origin === 'manual' || screen?.kind === 'rewritten' || (screen?.kind === 'verdict' && screen.result.verdict === 'ready')
    return { todo: t, screen, ticked: overrides[textKey(t)] ?? ready }
  })
  const rowsById = useMemo(() => new Map((preview?.rows ?? []).map((r) => [r.todoId, r])), [preview])
  const tick = (t: Todo, on: boolean) => setOverrides((was) => ({ ...was, [textKey(t)]: on }))
  const chosen = rows.filter((r) => r.ticked)
  const needsFolder = preview !== null && todos.some((t) => usesGroupFolder(rowsById.get(t.id)))
  // The group's folder unless it is gone, else the folder most of its tasks run in, else Home's remembered folder, else
  // the newest recent one: settled once the preview and the folders are both read, so it never depends on which came
  // first. A folder Chad picks replaces it.
  const fallback =
    preview && known
      ? ((!preview.groupFolderGone && group.folder) || commonFolder(preview.rows) || known.remembered || known.recent[0] || null)
      : null
  const picked = explicit ?? fallback
  // A folder picked here shows first among the recent ones when it was not one of them.
  const listed = known?.recent ?? []
  const recent = explicit && !listed.includes(explicit) ? [explicit, ...listed] : listed
  // Send waits for the preview and the permission, for every ticked Auto task's screen, for a folder for every ticked
  // task that needs the group's, and on no ticked task the preview says cannot run.
  const blocked =
    copilot ||
    preview === null ||
    permission === null ||
    chosen.some((r) => r.screen?.kind === 'screening') ||
    chosen.some((r) => rowsById.get(r.todo.id)?.error) ||
    chosen.some((r) => usesGroupFolder(rowsById.get(r.todo.id)) && !picked) ||
    extrasError !== null
  // A folder picked from the list or the native dialog: shown at once and saved on the group.
  const pickFolder = (folder: string) => {
    setExplicit(folder)
    return onSetFolder(group.id, folder)
  }

  // Add and remove save the list on the group and show what main kept; a refusal shows as the dialog's error and the
  // previous list stays.
  const extraControls = useExtraFolders(action, {
    extras,
    main: needsFolder ? picked : null,
    recent: known?.recent ?? NO_FOLDERS,
    save: async (next) => setOwn(await onSetExtraFolders(group.id, next)),
    chooseFolder,
    disabled: action.busy,
  })

  const send = () =>
    void action.run(async () => {
      if (!permission || copilot) return
      const texts = new Map(todos.map((t) => [t.id, t.text]))
      // The screen each Auto task was sent or held on: the verdict it showed.
      const screens = Object.fromEntries(rows.flatMap((r) => (r.screen?.kind === 'verdict' ? [[r.todo.id, r.screen.result.id]] : [])))
      const held = rows.filter((r) => !r.ticked && !recordedHeld.current.has(r.todo.id)).map((r) => r.todo.id)
      const result = await onSend({
        groupId: group.id,
        todoIds: chosen.map((r) => r.todo.id),
        held,
        folder: needsFolder ? picked : null,
        extraFolders: extras,
        choice: { provider: choice.provider, model: choice.model, effort: choice.effort, fast: choice.fast },
        permissionProfile: permission,
        screens,
      })
      for (const id of held) recordedHeld.current.add(id)
      if (result.failed.length === 0) onClose()
      else setFailed(result.failed.map((f) => ({ todoId: f.todoId, text: texts.get(f.todoId) ?? 'A task', error: f.error })))
    })

  const count = chosen.length
  return (
    <Dialog.Root open onOpenChange={(open) => !open && !action.busy && onClose()}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${styles.content}`} aria-describedby={undefined}>
          <VStack gap="padding-2xl">
            <div className={styles.head}>
              <Dialog.Title asChild>
                <Text variant="heading-h3" as="h2" className={styles.title}>
                  {`Send "${group.name}"`}
                </Text>
              </Dialog.Title>
              <Text variant="body-sm" tone="secondary" as="span" className={styles.agent}>
                {`${PROVIDER_LABEL[choice.provider]} · ${agentLabel(choice.model, choice.fast, choice.effort, choice.provider)}`}
                <Text variant="body-sm" tone="tertiary" as="span">
                  {' (your default)'}
                </Text>
              </Text>
            </div>
            <ul className={styles.rows} aria-label={`Tasks in ${group.name}`}>
              {rows.map(({ todo: t, screen, ticked }) => (
                <SendRow
                  key={t.id}
                  todo={t}
                  screen={screen}
                  ticked={ticked}
                  preview={rowsById.get(t.id)}
                  previewing={preview === null && previewError === null}
                  groupFolder={picked}
                  busy={action.busy}
                  onTick={(on) => tick(t, on)}
                  onRewrite={(rewrite) =>
                    void action.run(async () => {
                      // Marked before the edit lands, so the new text is never screened in this send; a failed
                      // edit takes the mark back.
                      const key = textKey({ id: t.id, text: rewrite })
                      asked.current.add(key)
                      setRewritten((was) => new Set(was).add(key))
                      try {
                        await onUpdate(t.id, { text: rewrite })
                      } catch (err) {
                        asked.current.delete(key)
                        setRewritten((was) => new Set([...was].filter((k) => k !== key)))
                        throw err
                      }
                    })
                  }
                />
              ))}
            </ul>
            {needsFolder && (
              <div className={styles.folder}>
                <Text variant="body-sm" tone="secondary" as="span">
                  Folder for tasks without one
                </Text>
                <FolderPicker
                  value={picked}
                  recent={recent}
                  disabled={action.busy}
                  onChange={(folder) => void action.run(() => pickFolder(folder))}
                  onChoose={() =>
                    void action.run(async () => {
                      const folder = await chooseFolder()
                      if (folder) await pickFolder(folder)
                    })
                  }
                />
                {preview?.groupFolderGone && explicit === null && (
                  <Text variant="body-sm" as="span" className={styles.gone}>
                    Folder gone
                  </Text>
                )}
              </div>
            )}
            {copilot ? (
              <Text variant="body-sm" tone="secondary">
                To send a task group, choose Claude, Codex or Gemini as your default model in Settings.
              </Text>
            ) : (
              <div className={styles.folder}>
                <Text variant="body-sm" tone="secondary" as="span">
                  Extra folders for every session
                </Text>
                <FolderSet chips={extraControls.chips} menu={extraControls.menu} />
              </div>
            )}
            {(failed.length > 0 || extrasError || previewError || permissionError || action.error) && (
              <div role="alert" className={styles.failures}>
                {failed.map((f) => (
                  <Text key={f.todoId} variant="body-sm" tone="system-destructive">
                    {`"${f.text}" did not start: ${f.error}`}
                  </Text>
                ))}
                {extrasError && (
                  <HStack gap="gap-md" align="center">
                    <Text variant="body-sm" tone="system-destructive">
                      {extrasError}
                    </Text>
                    <Button hierarchy="ghost" size="xs" disabled={action.busy} onClick={() => void action.run(onReloadGroups)}>
                      Retry
                    </Button>
                  </HStack>
                )}
                {previewError && (
                  <Text variant="body-sm" tone="system-destructive">
                    {previewError}
                  </Text>
                )}
                {permissionError && (
                  <Text variant="body-sm" tone="system-destructive">
                    {permissionError}
                  </Text>
                )}
                {action.error && (
                  <Text variant="body-sm" tone="system-destructive">
                    {action.error}
                  </Text>
                )}
              </div>
            )}
            <HStack gap="gap-lg" justify="end">
              <Dialog.Close asChild>
                <Button hierarchy="secondary" size="sm" disabled={action.busy}>
                  Cancel
                </Button>
              </Dialog.Close>
              <Button hierarchy="primary" size="sm" disabled={count === 0 || blocked || action.busy} onClick={send}>
                {`Send ${plural(count, 'session', 'sessions')}`}
              </Button>
            </HStack>
          </VStack>
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}

/**
 * One task: its tick (named by its text) and where it would run (its own folder, or the group's; "Folder gone" when
 * the folder it came from no longer exists); under it, Auto or Manual, its screen (Screening..., a verdict with its
 * reason, or Not screened with why) and why it cannot run when the preview says so; and for Needs detail, the rewrite
 * in full with Use rewrite.
 */
function SendRow({
  todo,
  screen,
  ticked,
  preview,
  previewing,
  groupFolder,
  busy,
  onTick,
  onRewrite,
}: {
  todo: Todo
  screen: RowScreen | null
  ticked: boolean
  preview: SendPreviewRow | undefined
  previewing: boolean
  groupFolder: string | null
  busy: boolean
  onTick(on: boolean): void
  onRewrite(rewrite: string): void
}) {
  const own = !usesGroupFolder(preview) && preview?.folder ? preview.folder : null
  const folder = own ?? groupFolder
  return (
    <li className={styles.row} aria-label={todo.text}>
      <div className={styles.line}>
        <InputControlItem
          variant="checkbox"
          className={styles.tick}
          state={ticked ? 'selected' : 'enabled'}
          aria-label={`Send ${todo.text}`}
          label={
            <Text variant="body-md" as="span" tone="inherit" className={styles.text} title={todo.text}>
              {todo.text}
            </Text>
          }
          onToggle={() => onTick(!ticked)}
        />
        <div className={styles.where}>
          {preview?.sourceGone && (
            <Text variant="body-sm" as="span" className={styles.gone}>
              Folder gone
            </Text>
          )}
          {!previewing && (
            <Text variant="body-sm" tone={folder ? 'tertiary' : 'secondary'} as="span" className={styles.folderName} title={folder ?? undefined}>
              {folder ? folderName(folder) : 'No folder'}
            </Text>
          )}
        </div>
      </div>
      <div className={styles.detail}>
        <OriginTag todo={todo} />
        <ScreenFact screen={screen} />
        {preview?.error && (
          <Text variant="body-sm" as="span" className={styles.problem}>
            {preview.error}
          </Text>
        )}
      </div>
      {screen?.kind === 'verdict' && screen.result.verdict === 'needs_detail' && screen.result.rewrite && (
        <div className={styles.detail}>
          <Text variant="body-sm" tone="secondary" as="span" className={styles.reason}>
            {`Rewrite: ${screen.result.rewrite}`}
          </Text>
          <Button hierarchy="ghost" size="xs" disabled={busy} onClick={() => onRewrite((screen.result as TaskScreen).rewrite!)}>
            Use rewrite
          </Button>
        </div>
      )}
    </li>
  )
}

/** A row's screen: nothing for a Manual task, else its state: Screening..., its verdict and why, or why it has none. */
function ScreenFact({ screen }: { screen: RowScreen | null }) {
  if (!screen) return null
  if (screen.kind === 'screening')
    return (
      <Text variant="body-sm" tone="tertiary" as="span">
        Screening...
      </Text>
    )
  if (screen.kind === 'rewritten')
    return (
      <Tag color="lilac" className={styles.tag}>
        Ready
      </Tag>
    )
  if (screen.kind === 'error')
    return (
      <Text variant="body-sm" tone="tertiary" as="span" className={styles.reason}>
        {screen.error}
      </Text>
    )
  const { result } = screen
  return (
    <>
      <VerdictTag screen={result} />
      {result.verdict !== 'ready' && (
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.reason}>
          {result.reason}
        </Text>
      )}
    </>
  )
}
