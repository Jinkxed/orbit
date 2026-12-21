import { Button, HoverTooltip, Text, ToggleGroup } from '@orbit/design-system'
import { RotateCcw, X } from 'lucide-react'
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { errorMessage } from '../../shared/errors'
import { TERMINAL_CANCELLED, type TerminalInfo, type TerminalKind } from '../../shared/terminal'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { OpenExternal } from '../openExternal'
import { fitTerminal, focusTerminal, hideTerminal, reclaimSharedSize, showTerminal } from './liveTerminals'
import type { TerminalPanelProps } from './TerminalPanel'
import styles from './TerminalPanel.module.css'
import { terminalStatus } from './terminalStatus'

/** The shell's choice in the panel. */
const SHELL_LABEL = 'Shell'

/** What the panel says once Chad cancelled a start: his own choice, never shown as a failure. */
const CANCELLED = 'Cancelled'

/**
 * A session's terminal, at the bottom of its thread view: its agent's own TUI on the session, or Chad's shell in its
 * folder, switched in place. Opening the panel starts the chosen terminal when it is not running; a terminal that ended
 * stays on screen with how it ended until it is started again.
 */
export function TerminalPanelContent({
  bridge, sessionRef, terminalKey, agent, attach, kind, onKindChange, hideButton,
}: Omit<TerminalPanelProps, 'onHide'> & { kind: TerminalKind; onKindChange(kind: TerminalKind): void; hideButton: ReactNode }) {
  const openUrl = useContext(OpenExternal)
  const [terminals, setTerminals] = useState<TerminalInfo[] | null>(null)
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
  const screen = useRef<HTMLDivElement>(null)
  const shown = terminals?.find((t) => t.kind === kind) ?? null
  const error = listError ?? (failure?.kind === kind ? failure.message : null)
  /** An error to raise as one: anything but a cancel. */
  const alarm = error !== null && error !== CANCELLED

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
    if (terminals === null || opening || error || started.current.has(kind)) return
    // One already running counts as the start: once Orbit closes it, it stays closed here too.
    started.current.add(kind)
    if (!shown) open(kind)
  }, [terminals, kind, shown, opening, error, open])

  const visible = useDocumentVisible()
  const covered = useCovered()
  const visibleId = visible && !covered && shown?.running ? shown.id : null
  useEffect(() => {
    if (!visibleId) return
    bridge.terminals.visible(visibleId, true)
    return () => bridge.terminals.visible(visibleId, false)
  }, [bridge, visibleId])

  // The shown terminal's screen moves into this panel and takes the keyboard; it follows the panel's size.
  useEffect(() => {
    const el = screen.current
    if (!shown || !el) return
    showTerminal(bridge, shown.id, terminalKey, el, openUrl)
    if (shown.running) focusTerminal(shown.id)
    const observer = new ResizeObserver(() => fitTerminal(shown.id))
    observer.observe(el)
    const reclaim = () => reclaimSharedSize(bridge, shown.id)
    if (shown.running && shown.kind === 'attach') {
      window.addEventListener('focus', reclaim)
      el.addEventListener('focusin', reclaim)
    }
    return () => {
      window.removeEventListener('focus', reclaim)
      el.removeEventListener('focusin', reclaim)
      observer.disconnect()
      hideTerminal(shown.id, el)
    }
  }, [bridge, shown?.id, openUrl]) // eslint-disable-line react-hooks/exhaustive-deps

  // One Orbit closed and let go since this panel started it (the session marked done, its worktree removed).
  const gone = terminals !== null && !shown && !opening && started.current.has(kind)
  const status = gone ? 'Closed' : terminalStatus(shown)
  const choices = [...(agent ? [{ value: attach ? 'attach' : 'agent', label: agent }] : []), { value: 'shell', label: SHELL_LABEL }]

  return (
    <>
      <div className={styles.toolbar}>
        {choices.length > 1 ? (
          <ToggleGroup
            aria-label="Terminal"
            items={choices}
            value={kind}
            onValueChange={(v) => onKindChange(v as TerminalKind)}
          />
        ) : (
          <Text variant="body-sm" tone="secondary">
            {SHELL_LABEL}
          </Text>
        )}
        <Text variant="body-sm" tone={shown?.error || alarm ? 'system-destructive' : 'tertiary'} className={styles.status} role={alarm ? 'alert' : undefined}>
          {error ?? status ?? (opening ? 'Starting…' : '')}
        </Text>
        {opening === kind && kind !== 'shell' && (
          <Button
            hierarchy="ghost"
            size="xs"
            onClick={() => void bridge.terminals.cancel(sessionRef).catch((err: unknown) => setFailure({ kind, message: errorMessage(err) }))}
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
        {hideButton}
      </div>
      <div ref={screen} className={styles.screen} />
    </>
  )
}
