import { createContext, useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { commandCall, filterCommands } from '../../shared/commands'
import type { CommandListing, CommandTarget, SlashCommand } from '../../shared/commands'
import { errorMessage } from '../../shared/errors'
import { composing } from './keys'

export type ListCommands = (target: CommandTarget) => Promise<CommandListing>

/** Where the composers' `/` menus read a target's commands: the bridge's, set by the app shell. Outside it, none. */
export const CommandList = createContext<ListCommands>(async () => ({ commands: [], heldElsewhere: false }))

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
   * where main never reads the message as a command (a handoff, a fork across providers).
   */
  target: CommandTarget | null
  /** Orbit's own commands this composer runs, listed first, whenever the target is not held by another app. */
  orbit: OrbitCommand[]
  /** Whether a message may be sent now: one of Orbit's own runs only then. */
  canSend: boolean
  list: ListCommands
}

/** A target's list as fetched: its commands, whether another app holds it, and why it failed (then it holds nothing). */
interface Loaded extends CommandListing {
  key: string
  error: string | null
}

/** The command name being typed: a `/` as the box's first character and the word after it, nothing past it yet. */
const typedName = (text: string): string | null => /^\/(\S*)$/.exec(text)?.[1] ?? null

/** Whether `message` calls the command `name` (its first word, exactly). */
const calls = (message: string, name: string): boolean => commandCall(message, [{ name, description: '', source: 'builtin' }]) !== null

/** Orbit's own first, then the target's; a target command named like one of Orbit's is Orbit's. */
function merge(orbit: SlashCommand[], listed: SlashCommand[]): SlashCommand[] {
  const own = new Set(orbit.map((c) => c.name))
  return [...orbit, ...listed.filter((c) => !own.has(c.name))]
}

/**
 * A composer's `/` menu, on the Search bar's combobox pattern: focus stays in the box, which points at the active row.
 * It opens while the box holds `/` and a name being typed, and lists the matching commands (filterCommands). The
 * target's list is fetched once each time it opens. Orbit's own commands are offered whenever the target is not held by
 * another app (heldElsewhere), beside an empty or failed list too; a target held elsewhere offers nothing. Arrow keys
 * move; Enter or Tab completes the box to `/name ` (an input method's Enter never does); Escape, or leaving the box,
 * closes it until the text changes. A row completed, or a message sent, that calls one of Orbit's own commands runs it at
 * once and clears the box (when a message may be sent), whether or not the menu ever opened: a send with no list for
 * the target yet waits up to LIST_WAIT_MS for it, and runs Orbit's command unless the target turns out held elsewhere
 * (a list that fails or is late does not stop it). A target's row that was completed is named with the message
 * (pickedFor), so main refuses it when it has gone since rather than sending it as text.
 */
export function useSlashMenu({ text, setText, target, orbit, canSend, list }: SlashMenuOptions) {
  const query = typedName(text)
  // The text the menu was closed at (Escape, or the box let go of focus); any edit forgets it.
  const [closedAt, setClosedAt] = useState<string | null>(null)
  if (closedAt !== null && closedAt !== text) setClosedAt(null)
  const targetKey = target ? JSON.stringify(target) : null
  const showing = query !== null && closedAt !== text && targetKey !== null

  // The target's commands as last fetched, kept by the target they are for; the fetch still out, which a send shares.
  const [listed, setListed] = useState<Loaded | null>(null)
  const latest = useRef({ target, targetKey, list })
  latest.current = { target, targetKey, list }
  const inflight = useRef<{ key: string; promise: Promise<Loaded> } | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const load = (key: string): Promise<Loaded> => {
    if (inflight.current?.key === key) return inflight.current.promise
    const promise = latest.current.list(latest.current.target!).then(
      (r): Loaded => ({ key, commands: r.commands, heldElsewhere: r.heldElsewhere, error: null }),
      (err: unknown): Loaded => ({ key, commands: [], heldElsewhere: false, error: errorMessage(err) }),
    )
    inflight.current = { key, promise }
    void promise.then((loaded) => {
      // Shown only while it is the latest request and for the target the composer has now: a slower, older one (for a
      // target since left, or asked again since) never replaces what that target shows.
      if (inflight.current?.promise !== promise) return
      inflight.current = null
      if (mounted.current && latest.current.targetKey === key) setListed(loaded)
    })
    return promise
  }
  useEffect(() => {
    if (showing && targetKey) void load(targetKey)
  }, [showing, targetKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const mine = targetKey !== null && listed?.key === targetKey ? listed : null
  // Everything the menu offers for this target, before what is typed narrows it.
  const offered = mine && !mine.heldElsewhere ? merge(orbit.map((o) => o.command), mine.commands) : []
  const items = showing ? filterCommands(query, offered) : []
  // A failed list says so while nothing is typed after the slash, or what is typed still matches something.
  const error = showing && mine?.error && (query === '' || items.length > 0) ? mine.error : null
  const open = items.length > 0 || error !== null

  // The row picked out by the arrow keys or the pointer, for the name typed then. New text starts from the row named
  // exactly what is typed, else the first.
  const [picked, setPicked] = useState<{ query: string; name: string } | null>(null)
  const pickedAt = picked !== null && picked.query === query ? items.findIndex((c) => c.name === picked.name) : -1
  const at = pickedAt >= 0 ? pickedAt : Math.max(0, items.findIndex((c) => c.name === query))
  const activeName = items[at]?.name ?? null

  // The target's command a row completed, for as long as the box still calls it.
  const [completed, setCompleted] = useState<string | null>(null)
  if (completed !== null && !calls(text, completed)) setCompleted(null)

  const listId = useId()
  const optionId = (index: number) => `${listId}-${index}`
  const setActive = (name: string) => {
    if (query !== null) setPicked({ query, name })
  }
  const close = () => setClosedAt(text)

  const runOwn = (own: OrbitCommand) => {
    setText('')
    own.run()
  }
  // Counts every change of the box's text or the target: a decision made at one count is void at any other, even once
  // the text or target is back to what it was.
  const edits = useRef({ text, targetKey, n: 0 })
  if (edits.current.text !== text || edits.current.targetKey !== targetKey) edits.current = { text, targetKey, n: edits.current.n + 1 }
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
    if (mine) return mine.heldElsewhere ? deliver() : runOwn(own)
    const decision = { edit: edits.current.n }
    deciding.current = decision
    const late = new Promise<null>((r) => setTimeout(() => r(null), LIST_WAIT_MS))
    void Promise.race([load(targetKey!), late]).then((loaded) => {
      if (deciding.current !== decision) return
      deciding.current = null
      if (!mounted.current || edits.current.n !== decision.edit) return
      if (loaded?.heldElsewhere) deliver()
      else runOwn(own)
    })
  }

  /** The target's command `message` calls when a row completed it; undefined for text typed without the menu. */
  const pickedFor = (message: string): string | undefined => (completed !== null && calls(message, completed) ? completed : undefined)

  /** Completes the box to a row: one of Orbit's own runs at once (when a message may be sent); any other leaves `/name ` there for its arguments. */
  const onPick = (name: string) => {
    const own = orbit.find((o) => o.command.name === name)
    if (own && canSend) return runOwn(own)
    setText(`/${name} `)
    if (!own) setCompleted(name)
  }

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
      setActive(items[(at + step + items.length) % items.length]!.name)
      return true
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
      e.preventDefault()
      onPick(activeName)
      return true
    }
    return false
  }

  const comboboxProps: Record<string, string | boolean> = {
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': open,
    ...(open ? { 'aria-controls': listId } : {}),
    ...(activeName !== null ? { 'aria-activedescendant': optionId(at) } : {}),
  }

  return { open, items, activeName, error, listId, optionId, setActive, onKeyDown, onPick, sendOrRun, pickedFor, close, comboboxProps }
}

export type SlashMenuState = ReturnType<typeof useSlashMenu>
