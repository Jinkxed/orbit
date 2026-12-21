import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { ChevronDown } from 'lucide-react'
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { errorMessage } from '../../shared/errors'
import type { TerminalKind } from '../../shared/terminal'
import type { SessionRef } from '../../shared/thread'
import type { OrbitBridge } from '../../shared/types'
import { setTerminalHeight } from '../usage/terminalHeight'
import styles from './TerminalPanel.module.css'

/** The panel's height across sessions and launches, as Chad last dragged it. */
const HEIGHT_KEY = 'orbit.terminal.height'
const DEFAULT_HEIGHT = 300
const MIN_HEIGHT = 140
/** The most of the thread view's height the panel takes, so the thread and composer stay in view. */
const MAX_SHARE = 0.7
/** The kind each session's panel showed last, so coming back shows the same one. */
const lastKind = new Map<string, TerminalKind>()

const savedHeight = (): number => {
  const n = Number(localStorage.getItem(HEIGHT_KEY))
  return Number.isFinite(n) && n >= MIN_HEIGHT ? n : DEFAULT_HEIGHT
}

export interface TerminalPanelProps {
  bridge: OrbitBridge
  sessionRef: SessionRef
  /** The session's key as main's terminal events name it (terminalKey). */
  terminalKey: string
  /** The session's agent TUI by name ("Codex"), when it can open one; null offers only the shell. */
  agent: string | null
  /** Connect to a shared terminal. This panel never starts a replacement CLI. */
  attach?: boolean
  onHide(): void
}

type PanelContent = typeof import('./TerminalPanelContent')
let loadedContent: PanelContent | null = null
let contentLoad: Promise<PanelContent> | undefined

function loadContent(): Promise<PanelContent> {
  return contentLoad ??= import('./TerminalPanelContent').then(
    (content) => (loadedContent = content),
    (err: unknown) => {
      contentLoad = undefined
      throw err
    },
  )
}

/** Reserves the terminal's space while its screen and keyboard code load on first open. */
export function TerminalPanel({ onHide, ...props }: TerminalPanelProps) {
  const { agent, attach, terminalKey } = props
  // A run that gains an agent during the import keeps the shell it opened with.
  const [chosen, setChosen] = useState<TerminalKind>(() => {
    if (!agent) return 'shell'
    return attach ? 'attach' : lastKind.get(terminalKey) ?? 'agent'
  })
  const kind = agent ? chosen : 'shell'
  const [content, setContent] = useState(loadedContent)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [height, setHeight] = useState(savedHeight)
  /** The most the view has room for now (MAX_SHARE of it), so a height kept from a taller window never crowds it out. */
  const [room, setRoom] = useState(Infinity)
  const panel = useRef<HTMLElement>(null)
  const shownHeight = Math.max(MIN_HEIGHT, Math.min(height, room))

  useEffect(() => {
    if (!attach) lastKind.set(terminalKey, kind)
  }, [attach, kind, terminalKey])

  useEffect(() => {
    if (content) return
    let mounted = true
    void loadContent().then(
      (loaded) => mounted && setContent(loaded),
      (err: unknown) => mounted && setLoadError(errorMessage(err)),
    )
    return () => {
      mounted = false
    }
  }, [content])

  // Follow the available room and keep usage above the actual panel, including during a drag.
  useEffect(() => {
    const el = panel.current
    const view = el?.parentElement
    if (!el || !view) return
    const observer = new ResizeObserver(() => {
      setRoom(view.clientHeight * MAX_SHARE)
      setTerminalHeight(el.offsetHeight)
    })
    observer.observe(view)
    observer.observe(el)
    return () => {
      observer.disconnect()
      setTerminalHeight(null)
    }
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

  const Content = content?.TerminalPanelContent
  const loadFailed = loadError !== null
  const hideButton = (
    <HoverTooltip content="Hide terminal" focusable={false}>
      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ChevronDown />} aria-label="Hide terminal" onClick={onHide} />
    </HoverTooltip>
  )

  return (
    <section ref={panel} className={styles.panel} style={{ height: shownHeight }} aria-label="Terminal">
      <div className={styles.handle} role="separator" aria-orientation="horizontal" aria-label="Resize terminal" onPointerDown={drag} />
      {Content ? (
        <Content {...props} kind={kind} onKindChange={setChosen} hideButton={hideButton} />
      ) : (
        <div className={styles.toolbar}>
          <Text variant="body-sm" tone={loadFailed ? 'system-destructive' : 'tertiary'} className={styles.status} role={loadFailed ? 'alert' : 'status'}>
            {loadFailed ? `Could not load the terminal. ${loadError}` : 'Loading terminal…'}
          </Text>
          {hideButton}
        </div>
      )}
    </section>
  )
}
