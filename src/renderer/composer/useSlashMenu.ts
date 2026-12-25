import { createContext, startTransition, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent, RefObject, SyntheticEvent } from 'react'
import { commandCall, filterCommands, SOURCE_LABEL } from '../../shared/commands'
import type { CommandListing, CommandTarget, SlashCommand } from '../../shared/commands'
import { errorMessage } from '../../shared/errors'
import type { FileListing } from '../../shared/files'
import { basename } from '../../shared/text'
import { folderName } from '../board/folders'
import { useCaretAfter } from './caret'
import { composing } from './keys'

export type ListCommands = (target: CommandTarget, refreshPlugins?: boolean) => Promise<CommandListing>
type ListFiles = (target: CommandTarget, extraFolders?: string[]) => Promise<FileListing>

const NO_COMMANDS: CommandListing = { commands: [], heldElsewhere: false }
const NO_FILES: FileListing = { files: [], truncated: false }

/** Where the composers' `/` menus read a target's commands: the bridge's, set by the app shell. Outside it, none. */
export const CommandList = createContext<ListCommands>(async () => NO_COMMANDS)
/** Where the composers' `@` menus read a target's folder's files: the bridge's, set by the app shell. Outside it, none. */
export const FileList = createContext<ListFiles>(async () => NO_FILES)

/**
 * How long a folder's files, once listed, serve the `@` menu again without a new listing: the words of one message
 * share one, and a file made since shows within this.
 */
const FILES_FRESH_MS = 10_000

/** The most file rows the `@` menu shows at once; typing narrows the rest in. */
export const FILE_ROWS = 50

/** How long a send that names one of Orbit's own commands waits for the target's list before deciding. */
export const LIST_WAIT_MS = 3000

/** One of Orbit's own commands, run by the composer instead of being sent. */
export interface OrbitCommand {
  command: SlashCommand
  run(): void
}

export interface SlashMenuOptions {
  /** The box's text, and how to set it (a row completed, or the box cleared once one of Orbit's own ran). */
  text: string
  setText(text: string): void
  /**
   * Whose commands to list; null: no menu and nothing run, where there is no session or folder to ask about yet, or
   * where main never reads the message as a command (a fork across providers).
   */
  target: CommandTarget | null
  /**
   * Whose folder's files the `@` menu lists, where that is not `target` (a fork across providers: no commands, but
   * a folder); null: no `@` menu. Absent: `target`.
   */
  fileTarget?: CommandTarget | null
  /**
   * What the file listing depends on beyond its target, where main reads it from the session (a reply's extra
   * folders): a change lists the files again at once rather than serving the last listing for FILES_FRESH_MS.
   */
  filesVersion?: string
  /** A new session's extra folders (absolute), listed beside its folder's files; a session's own are read by main. */
  fileExtras?: readonly string[]
  /** Orbit's own commands this composer runs, listed first, whenever the target is not held by another app. */
  orbit: OrbitCommand[]
  /** Whether a message may be sent now: one of Orbit's own runs only then. */
  canSend: boolean
  list: ListCommands
  files: ListFiles
}

const NO_EXTRAS: readonly string[] = []

/** A row of the menu: what it completes to (a command's name, a file's path), and how it reads. */
interface MenuRow {
  name: string
  label: string
  description?: string
  /** Where a command comes from (its source's label); none for a file. */
  count?: string
}

/** A target's list as fetched, kept by the target it is for, when, and why it failed (then it holds nothing). */
interface Loaded<T> {
  value: T
  error: string | null
  at: number
}

/**
 * The word the caret is in when it starts with `/` or `@`: the run of non-space text around the caret, what is typed
 * after the trigger up to the caret (`query`), and whether only space comes before it (`leading`). A `/` word holding
 * another slash is a path, never a command; the caret before the trigger is not in it.
 */
interface Trigger {
  kind: '/' | '@'
  start: number
  end: number
  query: string
  leading: boolean
}

export function triggerAt(text: string, caret: number): Trigger | null {
  let start = caret
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--
  const kind = text[start]
  if ((kind !== '/' && kind !== '@') || caret === start) return null
  let end = caret
  while (end < text.length && !/\s/.test(text[end]!)) end++
  // A command's name never holds a slash (SLASH_NAME): a word that does is a path.
  if (kind === '/' && text.slice(start + 1, end).includes('/')) return null
  return { kind, start, end, query: text.slice(start + 1, caret), leading: text.slice(0, start).trim() === '' }
}

/** The files matching what was typed after `@`, case-insensitive: names that start with it, then names, then paths that contain it. */
export function filterFiles(query: string, files: readonly string[]): string[] {
  return rankFiles(query, files)
}

interface IndexedFile {
  path: string
  lower: string
  base: string
}

function indexFile(path: string): IndexedFile {
  const lower = path.toLowerCase()
  return { path, lower, base: basename(lower) }
}

function rankFiles(query: string, files: readonly (string | IndexedFile)[]): string[] {
  const q = query.toLowerCase()
  if (!q) return files.slice(0, FILE_ROWS).map((file) => typeof file === 'string' ? file : file.path)
  const ranked: string[][] = [[], [], []]
  for (const file of files) {
    const { path, lower, base } = typeof file === 'string' ? indexFile(file) : file
    if (!lower.includes(q)) continue
    const matches = ranked[base.startsWith(q) ? 0 : base.includes(q) ? 1 : 2]!
    if (matches.length < FILE_ROWS) matches.push(path)
    // Only a full set of prefix matches is final. A later name outranks any directory hit.
    if (ranked[0]!.length === FILE_ROWS) break
  }
  return ranked.flat().slice(0, FILE_ROWS)
}

const commandRow = (c: SlashCommand): MenuRow => ({ name: c.name, label: `/${c.name}`, ...(c.description ? { description: c.description } : {}), count: SOURCE_LABEL[c.source] })
/**
 * A file's row: its name, then the folder it is in. A file of an extra folder is an absolute path: its folder is named
 * by the extra root it starts with (main never keeps one extra inside another), then any subfolder.
 */
function fileRow(path: string, roots: readonly string[]): MenuRow {
  const slash = path.lastIndexOf('/')
  const dir = path.slice(0, slash)
  let description = dir
  if (path.startsWith('/')) {
    const root = roots.find((r) => dir === r || dir.startsWith(`${r}/`))
    description = root ? `${folderName(root)}${dir.slice(root.length)}` : basename(dir)
  }
  return { name: path, label: `@${path.slice(slash + 1)}`, ...(slash > 0 ? { description } : {}) }
}

/** Whether `message` calls the command `name` (its first word, exactly). */
const calls = (message: string, name: string): boolean => commandCall(message, [{ name, description: '', source: 'builtin' }]) !== null

/** Orbit's own first, then the target's; a target command named like one of Orbit's is Orbit's. */
function merge(orbit: SlashCommand[], listed: SlashCommand[]): SlashCommand[] {
  const own = new Set(orbit.map((c) => c.name))
  return [...orbit, ...listed.filter((c) => !own.has(c.name))]
}

/**
 * A target's list from `fetch`, fetched each time the menu asks for it (or, within `freshMs` of a good one for the same
 * target, that one again): the latest request for the target the composer has now is the one shown (a slower, older
 * one, for a target since left or asked again since, never replaces it), and a send shares the fetch still out.
 */
function useTargetList<T>(
  fetch: (target: CommandTarget) => Promise<T>,
  empty: T,
  target: CommandTarget | null,
  targetKey: string | null,
  mounted: RefObject<boolean>,
  source: object,
  freshMs = 0,
) {
  const scope = useMemo(() => ({}), [targetKey, source])
  const [loaded, setLoaded] = useState<(Loaded<T> & { scope: object }) | null>(null)
  const latest = useRef({ target, scope, fetch })
  latest.current = { target, scope, fetch }
  const inflight = useRef<{ scope: object; promise: Promise<Loaded<T>> } | null>(null)
  const load = (fetch = latest.current.fetch): Promise<Loaded<T>> => {
    if (latest.current.scope !== scope || !latest.current.target) return Promise.resolve({ value: empty, error: null, at: Date.now() })
    if (inflight.current?.scope === scope) return inflight.current.promise
    if (loaded?.scope === scope && !loaded.error && Date.now() - loaded.at < freshMs) return Promise.resolve(loaded)
    const promise = fetch(latest.current.target).then(
      (value): Loaded<T> => ({ value, error: null, at: Date.now() }),
      (err: unknown): Loaded<T> => ({ value: empty, error: errorMessage(err), at: Date.now() }),
    )
    inflight.current = { scope, promise }
    void promise.then((done) => {
      if (inflight.current?.promise !== promise) return
      inflight.current = null
      if (mounted.current && latest.current.scope === scope) {
        startTransition(() => setLoaded({ ...done, scope }))
      }
    })
    return promise
  }
  return { mine: targetKey !== null && loaded?.scope === scope ? loaded : null, load, scope }
}

/**
 * A composer's `/` and `@` menu, on the Search bar's combobox pattern: focus stays in the box, which points at the active
 * row. It opens while the caret is in a word that starts with `/` or `@` (triggerAt), anywhere in the box.
 *
 * `/` lists the matching commands (filterCommands), the target's list fetched once each time it opens. As the box's
 * only word, Orbit's own commands are offered too, whenever the target is not held by another app (heldElsewhere),
 * beside an empty or failed list; anywhere else only the target's (Orbit's own run only as the whole message). A target
 * held elsewhere offers no commands; a row named like one of Orbit's is offered only where Orbit's would be (the box
 * holds the word alone), as a send runs Orbit's for any message whose first word names it. `@` lists the file target's
 * folder's files (filterFiles), at most FILE_ROWS at once, fetched once each time it opens (one listing serving again
 * for FILES_FRESH_MS), held elsewhere or not; a listing that failed, stopped at FILE_LIST_MAX, or met an extra folder
 * that is gone or cannot be read says so under any query.
 *
 * Arrow keys move; Enter or Tab completes the word to `/name ` or `@path ` and puts the caret after it (an input
 * method's Enter never does); Escape, or leaving the box, closes it until the text changes. A row completed, or a
 * message sent, that calls one of Orbit's own commands runs it at once and clears the box (when a message may be sent),
 * whether or not the menu ever opened: a send with no list for the target yet waits up to LIST_WAIT_MS for it, and runs
 * Orbit's command unless the target turns out held elsewhere (a list that fails or is late does not stop it). A
 * target's row completed as the first word is named with the message (pickedFor), so main refuses it when it has gone
 * since rather than sending it as text.
 */
export function useSlashMenu({ text, setText, target, fileTarget = target, filesVersion = '', fileExtras = NO_EXTRAS, orbit, canSend, list, files }: SlashMenuOptions) {
  const input = useRef<HTMLTextAreaElement>(null)
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  // The caret as last read from the box, with the text it was read at. Text set from outside the box (a recalled prompt,
  // dictation, the box cleared) is read at its end until the box says where the caret went: once the text is in,
  // after every layout effect has placed the caret (a recalled prompt puts it at the start), it is read again.
  const [caret, setCaret] = useState<{ text: string; at: number } | null>(null)
  useEffect(() => {
    const el = input.current
    if (el && el.value === text && (caret?.text !== text || caret.at !== el.selectionStart)) setCaret({ text, at: el.selectionStart })
  }, [text]) // eslint-disable-line react-hooks/exhaustive-deps
  // The text the menu was closed at (Escape, or the box let go of focus); any edit forgets it.
  const [closedAt, setClosedAt] = useState<string | null>(null)
  if (closedAt !== null && closedAt !== text) setClosedAt(null)
  const targetKey = target ? JSON.stringify(target) : null
  const fileKey = fileTarget ? JSON.stringify([fileTarget, filesVersion, fileExtras]) : null
  const trigger = closedAt !== text ? triggerAt(text, caret !== null && caret.text === text ? caret.at : text.length) : null
  const showing = trigger && (trigger.kind === '/' ? targetKey : fileKey) !== null ? trigger : null

  const commands = useTargetList(list, NO_COMMANDS, target, targetKey, mounted, list)
  const folderFiles = useTargetList((t) => files(t, [...fileExtras]), NO_FILES, fileTarget, fileKey, mounted, files, FILES_FRESH_MS)
  const showingKind = showing?.kind ?? null
  useEffect(() => {
    if (showingKind !== '/' || !targetKey) return
    let closed = false
    void commands.load().then(({ value }) => {
      if (!closed && value.canRefreshPlugins) void commands.load((t) => list(t, true))
    })
    return () => { closed = true }
  }, [showingKind, commands.scope]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (showingKind === '@' && fileKey) void folderFiles.load()
  }, [showingKind, folderFiles.scope]) // eslint-disable-line react-hooks/exhaustive-deps

  const mine = commands.mine
  const fileList = folderFiles.mine
  // Orbit's own only for a message that is the word alone: they take no arguments, and run on the whole box.
  const whole = showing !== null && showing.leading && text.slice(showing.end).trim() === ''
  const usable = mine && !mine.value.heldElsewhere ? mine.value.commands : null
  const showingQuery = showing?.query ?? ''
  const indexedFiles = useMemo(() => fileList?.value.files.map(indexFile), [fileList])
  const fileRows = useMemo(
    () => (showingKind === '@' && fileList && indexedFiles ? rankFiles(showingQuery, indexedFiles).map((path) => fileRow(path, fileList.value.roots ?? [])) : []),
    [showingKind, showingQuery, fileList, indexedFiles],
  )
  const leading = showing?.leading ?? false
  const commandRows = useMemo(() => {
    if (showingKind !== '/') return []
    // Only the leading word can dispatch an Orbit command. Commands marked firstWord cannot be inserted later.
    const own = orbit.map((o) => o.command)
    const ownNames = new Set(own.map((c) => c.name))
    const fits = (c: SlashCommand) => leading ? !ownNames.has(c.name) : !c.firstWord
    const offered = usable && whole ? merge(own, usable) : (usable ?? []).filter(fits)
    return filterCommands(showingQuery, offered).map(commandRow)
  }, [showingKind, showingQuery, leading, orbit, usable, whole])
  let rows: MenuRow[] = []
  let shownList: Loaded<unknown> | null = null
  let truncated = false
  let gone: readonly string[] = []
  let unreadable: readonly string[] = []
  if (showing?.kind === '/') {
    rows = commandRows
    shownList = mine
  } else if (showing?.kind === '@') {
    rows = fileRows
    shownList = fileList
    // A folder with more files than the list holds says the rows come from the first FILE_LIST_MAX, matches or none.
    truncated = fileList?.value.truncated === true
    // An extra folder that is gone lists nothing: the menu says which, so its missing files are not taken for none.
    gone = fileList?.value.gone ?? []
    unreadable = fileList?.value.unreadable ?? []
  }
  // A failed list says so. A failed command list, while nothing is typed after the slash or what is typed still
  // matches something (a `/` starts paths too); a failed file list, under any query, so no match is never mistaken for
  // no file.
  const error = showing && shownList?.error && (showing.kind === '@' || showing.query === '' || rows.length > 0) ? shownList.error : null
  const open = rows.length > 0 || error !== null || truncated || gone.length > 0 || unreadable.length > 0

  // The row picked out by the arrow keys or the pointer, for the word typed then. New text starts from the row named
  // exactly what is typed, else the first.
  const pickScope = showing?.kind === '@' ? folderFiles.scope : commands.scope
  const pickKey = showing ? `${showing.kind}${showing.query}` : null
  const lastRows = useRef({ rows, pickScope, text, start: showing?.start, end: showing?.end })
  lastRows.current = { rows, pickScope, text, start: showing?.start, end: showing?.end }
  const [picked, setPicked] = useState<{ key: string; name: string; scope: object } | null>(null)
  const pickedAt = picked !== null && picked.key === pickKey && picked.scope === pickScope ? rows.findIndex((r) => r.name === picked.name) : -1
  const at = pickedAt >= 0 ? pickedAt : Math.max(0, rows.findIndex((r) => r.name === showing?.query))
  const activeName = rows[at]?.name ?? null

  // The target's command a row completed as the first word, for as long as the box still calls it.
  const [completed, setCompleted] = useState<string | null>(null)
  if (completed !== null && !calls(text, completed)) setCompleted(null)

  const show = useCaretAfter(setText)

  const listId = useId()
  const optionId = (index: number) => `${listId}-${index}`
  const setActive = (name: string) => {
    if (pickKey !== null) setPicked({ key: pickKey, name, scope: pickScope })
  }
  const close = () => setClosedAt(text)

  const runOwn = (own: OrbitCommand) => {
    setText('')
    own.run()
  }
  // Counts every change of the box's text or the target: a decision made at one count is void at any other, even once
  // the text or target is back to what it was.
  const edits = useRef({ text, scope: commands.scope, n: 0 })
  if (edits.current.text !== text || edits.current.scope !== commands.scope) edits.current = { text, scope: commands.scope, n: edits.current.n + 1 }
  // A send waiting on the list to decide, bound to the edit count it was sent at: the same send again meanwhile is
  // ignored, and only the latest decision may act.
  const deciding = useRef<{ edit: number } | null>(null)

  /**
   * Sends `message` through `deliver`, unless it calls one of Orbit's own commands (its arguments ignored) and the
   * target is not held elsewhere: that runs instead, clearing the box. With no list for the target yet it waits up to
   * LIST_WAIT_MS for one to decide, and then does nothing if the box's text or the target changed meanwhile, even back
   * again (what was sent since, words typed over it, went on its own), or a later send took the decision over.
   */
  const sendOrRun = (message: string, deliver: () => void): void => {
    const pending = deciding.current
    if (pending && pending.edit === edits.current.n) return
    const own = targetKey !== null && canSend ? orbit.find((o) => calls(message, o.command.name)) : undefined
    if (!own) return deliver()
    if (mine) return mine.value.heldElsewhere ? deliver() : runOwn(own)
    const decision = { edit: edits.current.n }
    deciding.current = decision
    const late = new Promise<null>((r) => setTimeout(() => r(null), LIST_WAIT_MS))
    void Promise.race([commands.load(), late]).then((loaded) => {
      if (deciding.current !== decision) return
      deciding.current = null
      if (!mounted.current || edits.current.n !== decision.edit) return
      if (loaded?.value.heldElsewhere) deliver()
      else runOwn(own)
    })
  }

  /** The target's command `message` calls when a row completed it; undefined for text typed without the menu. */
  const pickedFor = (message: string): string | undefined => (completed !== null && calls(message, completed) ? completed : undefined)

  /**
   * Completes the word to a row: one of Orbit's own runs at once (when a message may be sent); any other puts `/name `
   * or `@path ` in the word's place, the caret after it and its space.
   */
  const onPick = (name: string) => {
    const current = lastRows.current
    if (!mounted.current || !showing || current.pickScope !== pickScope || current.rows !== rows || current.text !== text ||
      current.start !== showing.start || current.end !== showing.end) return
    const own = showing.kind === '/' && whole ? orbit.find((o) => o.command.name === name) : undefined
    if (own && canSend) return runOwn(own)
    // A path with a space in it is quoted, as Claude Code writes it, so it reads as one.
    const word = showing.kind === '@' && /\s/.test(name) ? `@"${name}"` : `${showing.kind}${name}`
    const before = text.slice(0, showing.start) + word
    // One space after it: the one already there, else a new one.
    const after = /^\s/.test(text.slice(showing.end)) ? text.slice(showing.end) : ` ${text.slice(showing.end)}`
    const value = before + after
    const at = before.length + 1
    setCaret({ text: value, at })
    if (input.current) show(input.current, value, at)
    else setText(value)
    if (showing.kind === '/' && showing.leading && !own) setCompleted(name)
  }

  /** Reads the caret from the box: on every edit and every move of the selection (an unmoved one renders nothing). */
  const track = (box: HTMLTextAreaElement) =>
    setCaret((c) => (c !== null && c.text === box.value && c.at === box.selectionStart ? c : { text: box.value, at: box.selectionStart }))

  /** The menu's keys while it is open; true when it took the key (the composer then does nothing with it). */
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    // An input method confirms its candidate with Enter; that key is the input method's.
    if (!open || composing(e)) return false
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      return true
    }
    if (!activeName) return false
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setActive(rows[(at + step + rows.length) % rows.length]!.name)
      return true
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
      e.preventDefault()
      onPick(activeName)
      return true
    }
    return false
  }

  /** The box's own props: the combobox's, the ref the caret is read and placed through, and its edits and moves. */
  const boxProps = {
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': open,
    ...(open ? { 'aria-controls': listId } : {}),
    ...(activeName !== null ? { 'aria-activedescendant': optionId(at) } : {}),
    ref: input,
    value: text,
    onChange: (e: ChangeEvent<HTMLTextAreaElement>) => {
      setText(e.target.value)
      track(e.target)
    },
    onSelect: (e: SyntheticEvent<HTMLTextAreaElement>) => track(e.currentTarget),
    onBlur: close,
  } as const

  return {
    open,
    kind: showing?.kind ?? '/',
    rows,
    activeName,
    error,
    truncated,
    gone,
    unreadable,
    listId,
    optionId,
    setActive,
    onKeyDown,
    onPick,
    sendOrRun,
    pickedFor,
    boxProps,
  }
}

export type SlashMenuState = ReturnType<typeof useSlashMenu>
