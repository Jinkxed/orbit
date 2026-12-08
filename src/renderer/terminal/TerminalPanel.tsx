import { Button, HoverTooltip, Text, ToggleGroup } from '@orbit/design-system'
import { ChevronDown, RotateCcw, X } from 'lucide-react'
import { useCallback, useContext, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { errorMessage } from '../../shared/errors'
import { TERMINAL_CANCELLED, type TerminalInfo, type TerminalKind } from '../../shared/terminal'
import type { SessionRef } from '../../shared/thread'
import type { OrbitBridge } from '../../shared/types'
import { OpenExternal } from '../openExternal'
import { fitTerminal, focusTerminal, hideTerminal, showTerminal } from './liveTerminals'
import styles from './TerminalPanel.module.css'

/** The panel's height across sessions and launches, as Chad last dragged it. */
const HEIGHT_KEY = 'orbit.terminal.height'
const DEFAULT_HEIGHT = 300
const MIN_HEIGHT = 140
/** The most of the thread view's height the panel takes, so the thread and composer stay in view. */
const MAX_SHARE = 0.7

const savedHeight = (): number => {
  const n = Number(localStorage.getItem(HEIGHT_KEY))
  return Number.isFinite(n) && n >= MIN_HEIGHT ? n : DEFAULT_HEIGHT
}

/** The shell's choice in the panel. */
const SHELL_LABEL = 'Shell'

/** What the panel says once Chad cancelled a start: his own choice, never shown as a failure. */
const CANCELLED = 'Cancelled'

/** The kind each session's panel showed last, so coming back shows the same one. */
const lastKind = new Map<string, TerminalKind>()

/** How a terminal stands, in a few words; null while it runs. */
export function terminalStatus(t: TerminalInfo | null): string | null {
  if (!t || t.running) return null
  if (t.error) return t.error
  if (t.closed) return 'Ended'
  if (t.signal) return `Ended by signal ${t.signal}`
  return t.exitCode ? `Exited with code ${t.exitCode}` : 'Exited'
}

export interface TerminalPanelProps {
  bridge: OrbitBridge
  sessionRef: SessionRef
  /** The session's key as main's terminal events name it (terminalKey). */
  terminalKey: string
  /** The session's agent TUI by name ("Codex"), when it can open one; null offers only the shell. */
  agent: string | null
  onHide(): void
}

/**
 * A session's terminal, at the bottom of its thread view: its agent's own TUI on the session, or Chad's shell in its
 * folder, switched in place. Opening the panel starts the chosen terminal when it is not running; a terminal that ended
 * stays on screen with how it ended until it is started again. The top edge drags to resize.
 */
export function TerminalPanel({ bridge, sessionRef, terminalKey, agent, onHide }: TerminalPanelProps) {
  const openUrl = useContext(OpenExternal)
  const [terminals, setTerminals] = useState<TerminalInfo[] | null>(null)
  // Its agent when it has one, else its shell, which stays chosen when an agent becomes available (its first turn).
  const [chosen, setChosen] = useState<TerminalKind>(() => lastKind.get(terminalKey) ?? (agent ? 'agent' : 'shell'))
  /** The kinds this panel started on its own: each once, so one Orbit closed (marked done, worktree removed) stays closed. */
  const started = useRef(new Set<TerminalKind>())
  /**
   * Why a kind could not open, or that Chad cancelled its start: shown, and its own start held, only while that kind is
   * the one shown.
   */
  const [failure, setFailure] = useState<{ kind: TerminalKind; message: string } | null>(null)
  /** The kind starting now, if one is: only an agent's start can be cancelled. */
  const [opening, setOpening] = useState<TerminalKind | null>(null)
  /** Why the session's terminals could not be read. */
  const [listError, setListError] = useState<string | null>(null)
  const [height, setHeight] = useState(savedHeight)
  /** The most the view has room for now (MAX_SHARE of it), so a height kept from a taller window never crowds it out. */
  const [room, setRoom] = useState(Infinity)
  const screen = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  // A session with no agent to open (one not yet started, or that Orbit does not drive) shows its shell.
  const kind: TerminalKind = agent ? chosen : 'shell'
  const shown = terminals?.find((t) => t.kind === kind) ?? null
  const error = listError ?? (failure?.kind === kind ? failure.message : null)
  /** An error to raise as one: anything but a cancel. */
  const alarm = error !== null && error !== CANCELLED
  const shownHeight = Math.max(MIN_HEIGHT, Math.min(height, room))

  // The session's terminals, and their changes as main tells them.
  useEffect(() => {
    let live = true
    setTerminals(null)
    void bridge.terminals.list(sessionRef).then(
      (list) => live && setTerminals(list),
      (err: unknown) => live && setListError(errorMessage(err)),
    )
    const off = bridge.onChange((e) => e.kind === 'terminals' && e.key === terminalKey && setTerminals(e.terminals))
    return () => {
      live = false
      off()
    }
  }, [bridge, terminalKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Opens one; what it opened arrives as a change event, like every other change to the session's terminals.
  const open = useCallback(
    (which: TerminalKind) => {
      setFailure(null)
      setListError(null)
      setOpening(which)
      bridge.terminals
        .open(sessionRef, which, 80, 24)
        // Cancelled only when main says so: a start that failed for its own reason as Chad cancelled says why.
        .catch((err: unknown) => {
          const message = errorMessage(err)
          setFailure({ kind: which, message: message === TERMINAL_CANCELLED ? CANCELLED : message })
        })
        .finally(() => setOpening(null))
    },
    [bridge, sessionRef],
  )

  // The shown kind starts once the session's terminals are known and it has none, once per panel; after that only Chad
  // starts it again.
  useEffect(() => {
    lastKind.set(terminalKey, kind)
    if (terminals === null || opening || error || started.current.has(kind)) return
    // One already running counts as the start: once Orbit closes it, it stays closed here too.
    started.current.add(kind)
    if (!shown) open(kind)
  }, [terminals, kind, shown, opening, error, open, terminalKey])

  // The shown terminal's screen moves into this panel and takes the keyboard; it follows the panel's size.
  useEffect(() => {
    const el = screen.current
    if (!shown || !el) return
    showTerminal(bridge, shown.id, terminalKey, el, openUrl)
    if (shown.running) focusTerminal(shown.id)
    const observer = new ResizeObserver(() => fitTerminal(shown.id))
    observer.observe(el)
    return () => {
      observer.disconnect()
      hideTerminal(shown.id, el)
    }
  }, [bridge, shown?.id, openUrl]) // eslint-disable-line react-hooks/exhaustive-deps

  // What sits on the view's bottom edge (the usage corner) rises above the panel while it is open. On the body, not the
  // root element, whose style the color theme writes.
  useEffect(() => {
    document.body.style.setProperty('--terminal-panel-height', `${shownHeight}px`)
    return () => void document.body.style.removeProperty('--terminal-panel-height')
  }, [shownHeight])

  // The room the view has follows its size (a window made shorter, another display).
  useEffect(() => {
    const view = panel.current?.parentElement
    if (!view) return
    const observer = new ResizeObserver(() => setRoom(view.clientHeight * MAX_SHARE))
    observer.observe(view)
    return () => observer.disconnect()
  }, [])

  // Dragging the top edge resizes it, within MIN_HEIGHT and MAX_SHARE of the view: drawn directly while it moves, then
  // kept (and saved) once let go.
  const drag = (start: ReactPointerEvent<HTMLDivElement>) => {
    const el = panel.current
    const view = el?.parentElement
    if (!el || !view) return
    start.preventDefault()
    const from = start.clientY
    const max = Math.max(MIN_HEIGHT, view.clientHeight * MAX_SHARE)
    let next = shownHeight
    const move = (e: PointerEvent) => {
      next = Math.round(Math.min(max, Math.max(MIN_HEIGHT, shownHeight + from - e.clientY)))
      el.style.height = `${next}px`
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      localStorage.setItem(HEIGHT_KEY, String(next))
      setHeight(next)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // One Orbit closed and let go since this panel started it (the session marked done, its worktree removed).
  const gone = terminals !== null && !shown && !opening && started.current.has(kind)
  const status = gone ? 'Closed' : terminalStatus(shown)
  const choices = [...(agent ? [{ value: 'agent', label: agent }] : []), { value: 'shell', label: SHELL_LABEL }]

  return (
    <section ref={panel} className={styles.panel} style={{ height: shownHeight }} aria-label="Terminal">
      <div className={styles.handle} role="separator" aria-orientation="horizontal" aria-label="Resize terminal" onPointerDown={drag} />
      <div className={styles.toolbar}>
        {choices.length > 1 ? (
          <ToggleGroup
            aria-label="Terminal"
            items={choices}
            value={kind}
            onValueChange={(v) => {
              setChosen(v as TerminalKind)
            }}
          />
        ) : (
          <Text variant="body-sm" tone="secondary">
            {SHELL_LABEL}
          </Text>
        )}
        <Text variant="body-sm" tone={shown?.error || alarm ? 'system-destructive' : 'tertiary'} className={styles.status} role={alarm ? 'alert' : undefined}>
          {error ?? status ?? (opening ? 'Starting…' : '')}
        </Text>
        {opening === 'agent' && kind === 'agent' && (
          <Button
            hierarchy="ghost"
            size="xs"
            onClick={() => void bridge.terminals.cancel(sessionRef).catch((err: unknown) => setFailure({ kind: 'agent', message: errorMessage(err) }))}
          >
            Cancel
          </Button>
        )}
        {(error || gone || (shown && !shown.running)) && (
          <Button hierarchy="ghost" size="xs" startIcon={<RotateCcw />} disabled={opening !== null} onClick={() => open(kind)}>
            Start again
          </Button>
        )}
        {shown?.running && (
          <HoverTooltip content="End this terminal" focusable={false}>
            <Button hierarchy="ghost" size="xs" iconOnly startIcon={<X />} aria-label="End this terminal" onClick={() => void bridge.terminals.close(shown.id)} />
          </HoverTooltip>
        )}
        <HoverTooltip content="Hide terminal" focusable={false}>
          <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ChevronDown />} aria-label="Hide terminal" onClick={onHide} />
        </HoverTooltip>
      </div>
      <div ref={screen} className={styles.screen} />
    </section>
  )
}
