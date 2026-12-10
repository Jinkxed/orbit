import { Button, HoverTooltip, Input, Text } from '@orbit/design-system'
import { ArrowLeft, ArrowRight, ArrowUpRight, ChevronRight, MoveHorizontal, Plus, SquareTerminal } from 'lucide-react'
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { errorMessage } from '../../shared/errors'
import { modelRoute } from '../../shared/models'
import { runAgent } from '../composer/RunSettings'
import { isObserved, outsideLine } from '../../shared/outside'
import { stopOwed } from '../../shared/status'
import type { ShellRun } from '../../shared/shell'
import type { SessionCost } from '../../shared/cost'
import { SESSION_TITLE_MAX, sessionKey, shellsOf } from '../../shared/thread'
import { AGENT_TERMINAL_TITLE, terminalKey } from '../../shared/terminal'
import { TerminalPanel } from '../terminal/TerminalPanel'
import type { ChildDefaults, SessionRef, SessionThread, ThreadItem, ThreadToolCall } from '../../shared/thread'
import { isCliProvider } from '../../shared/types'
import type { OrbitBridge, Provider } from '../../shared/types'
import { HostBadge, WorktreeBadge } from '../board/brands'
import { ACCENT_ICON, DoneCheck, PinButton } from '../board/status'
import { folderSummary } from '../board/folders'
import { GitChip } from '../board/GitChip'
import { TicketChip } from '../board/TicketChip'
import { draftFor, moveDraft, type Drafts } from '../composer/drafts'
import { threadPrompts } from '../composer/promptHistory'
import { SessionComposer } from '../composer/SessionComposer'
import type { SessionComposerProps } from '../composer/SessionComposer'
import { opensStarted, PROVIDER_LABEL } from '../composer/send'
import { DeliveryActions } from './DeliveryActions'
import { PendingCard } from './PendingCard'
import { ResumeCommand } from './ResumeCommand'
import { useAttended } from '../state/attended'
import { useAction } from '../state/useAction'
import { useInlineEdit } from '../state/useInlineEdit'
import type { VoiceStart } from '../views'
import { finalAnswer } from '../voice/finalAnswer'
import { useVoiceFollow } from '../voice/VoiceProvider'
import { itemSize, markBefore, readLeftOff, saveLeftOff } from './leftOff'
import { LiveStatus, unshownStep } from './LiveStatus'
import { Markdown } from './Markdown'
import { NextStepCard } from './NextStepCard'
import { OutsideApprovalCard } from './OutsideApprovalCard'
import { RunBlock, ShellBlock } from './ShellBlock'
import { FileChips, ImageRow, SentAttachments, type ImageUrl } from './SentAttachments'
import { FolderAccessNotice } from './FolderAccessNotice'
import { attachmentsTitle, type Attachment, type StoredAttachment } from '../../shared/attachments'
import { TaskList } from './TaskList'
import styles from './ThreadView.module.css'
import { ToolIcon } from './ToolIcon'
import { filePath, toolsSummary, toolView } from './toolViews'
import type { ToolView } from './toolViews'
import { LocalImageRow } from './LocalImages'
import { localImageRef } from '../../shared/localImages'
import type { LocalImageRef } from '../../shared/localImages'
import { useCovered } from '../state/covered'
import { useModels } from '../state/useModels'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import type { ShiftItemView, ShiftLink } from '../../shared/shifts'
import { ShiftStrip } from '../shifts/ShiftLinks'
import { ShiftSheet, type ShiftSource } from '../shifts/ShiftSheet'
import { canTakeOver } from '../../shared/shifts'
import { updateDraft } from '../composer/drafts'


/** Within this many pixels of the end counts as at the bottom: new messages keep the view pinned there. */
const BOTTOM_SLACK = 48
const nearEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK

export interface ThreadViewProps {
  bridge: OrbitBridge
  sessionRef: SessionRef
  /** Back to the board, or to the page that opened it. */
  onBack(): void
  /** Where Back goes, as its button names it: Home (the board) unless another page opened this thread. */
  backTo?: string
  /** Shows another session: the run a reply continues in (an outside session Orbit now drives). */
  onShow(ref: SessionRef): void
  /** The top session of the board card this one sits on, which New Child Session starts under; null (no button) when on none. */
  parent?: SessionRef | null
  /**
   * A session New Child Session started, with its prompt as its title until the board lists it; shows it like onShow.
   * `voice` when it was started by voice and voice carries on there.
   */
  onStarted?(ref: SessionRef, title: string, voice?: VoiceStart): void
  /**
   * The board card this session sits on, pinned (or unpinned) and marked done (or reopened) from here as from its pin and
   * check; null (no buttons) when on none.
   */
  card?: ThreadCard | null
  /**
   * Whether Chad opened this view himself (a click, a link), not the view restored at launch: only then does its first
   * load ask main to check a guarded folder Orbit holds no grant for (sessions.thread's `opened`). Reloads never do.
   */
  opened?: boolean
  /**
   * Each session's reply draft (its text and attached files), held by what outlives this view, so a session's reply box
   * finds it again after another session, card or page was open. Not the New Child Session box's: that box closes with
   * the view.
   */
  drafts?: Drafts
  /**
   * The costs of this session's side sessions on its card (sideSessionsUnder), which its composer adds to the session's
   * own, as the card does; none when it has none or sits on no card.
   */
  sideCosts?: readonly (SessionCost | undefined)[]
  /** Whether the thread opens wide (Settings' Session width) until this session's own toggle says otherwise. */
  wideDefault?: boolean
  /** This session's shift, and whether one can start here; none: no strip, no Run as a shift. */
  shift?: ThreadShift | null
}

export interface ThreadShift {
  /** The session's shift link (its board row's): a worker's own item, or the shift it was handed off to; null when none. */
  link: ShiftLink | null
  /** The item the link points at, as the shifts list holds it, for Take over; null until read. */
  item: ShiftItemView | null
  /** Codex can run workers (shiftsCanStart): Run as a shift is offered where a shift can start from this thread. */
  canStart: boolean
  /** Shows the shift on the Shifts tab. */
  onView(shiftId: string): void
}

interface ThreadCard {
  /** This session itself is marked done: each session on a card has its own done, a side session's apart from its top's. */
  done: boolean
  /** Marks this session done, or not; absent (no check) for one never done (the dot) or not listed yet (just started). */
  onSetDone?(done: boolean): Promise<unknown>
  /** What the pin names when it is not this session: the group whose card the session sits on. */
  pinTitle?: string
  pinned: boolean
  onPin(pinned: boolean): Promise<unknown>
}

/**
 * One board session's thread inside Orbit: what Chad asked, what the agent answered, and its tool calls folded between
 * them, read from the provider's own record and re-read while that record is written. Open approvals of a run Orbit
 * drives are answered here, and so are tool approvals the session waits on in its own app (forwarded by its hook),
 * above the composer; the composer at the bottom replies. The app the session lives in is one out-arrow away.
 * New Child Session turns the composer into one that starts a session under the card's top session (fresh or forked), and
 * the view moves to it once started.
 */
export function ThreadView({ bridge, sessionRef, onBack, backTo = 'Home', onShow, parent = null, onStarted, card = null, opened = false, drafts, sideCosts, wideDefault = false, shift = null }: ThreadViewProps) {
  const key = sessionKey(sessionRef)
  const draft = useMemo(() => drafts && draftFor(drafts, key), [drafts, key])
  const [data, setData] = useState<SessionThread | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  // A reply that moves the view takes voice with it; any other move ends voice.
  const voiceFollow = useVoiceFollow()
  const moveTo = (next: SessionRef, sent?: string) => {
    voiceFollow(next, sent)
    // The session goes on under its new ref, and so does its draft: what was typed for it, or a reply still going out,
    // whose clear then lands in the box the view moves to. So does its width, when it was toggled.
    if (drafts) moveDraft(drafts, key, sessionKey(next))
    const toggled = wideSessions.get(key)
    if (toggled !== undefined) wideSessions.set(sessionKey(next), toggled)
    onShow(next)
  }

  // Reads overlap when broadcasts arrive fast; only the newest read lands.
  const seq = useRef(0)
  // Shell command events seen: a read that started before the latest one keeps the commands that event showed.
  const shellEvents = useRef(0)
  // Chad opening the view counts once, for its first load only.
  const openedNow = useRef(opened)
  const load = useCallback(async () => {
    const mine = ++seq.current
    const shellsAt = shellEvents.current
    const asOpened = openedNow.current
    openedNow.current = false
    try {
      const next = await bridge.sessions.thread(sessionRef, asOpened ? { opened: true } : undefined)
      if (mine !== seq.current) return
      setData((prev) => {
        const merged = reconcile(prev, next)
        return { ...merged, shells: prev && shellEvents.current !== shellsAt ? prev.shells : keepShells(prev?.shells ?? [], merged.shells) }
      })
      setLoadError(null)
    } catch (err) {
      if (mine === seq.current) setLoadError(errorMessage(err))
    }
    // sessionRef is read through its key: a new object for the same session is the same session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, key])

  useEffect(() => {
    void load()
    void bridge.sessions.watch(sessionRef).catch(() => {})
    const off = bridge.onChange((e) => {
      // A reply held for this session went out: the view (and voice) follows it to the run now driving it, if it moved,
      // and voice awaits the answer to the text that went out (held replies go out joined as one message).
      if (e.kind === 'thread' && e.key === key && e.movedTo) {
        if (sessionKey(e.movedTo) !== key) return moveTo(e.movedTo, e.sent)
        if (e.sent !== undefined) voiceFollow(e.movedTo, e.sent)
      }
      // Shell commands change only themselves: no re-read of the record while their output streams.
      if (e.kind === 'shells') {
        return setData((d) => {
          if (!d || e.key !== d.shellsKey) return d
          shellEvents.current++
          return { ...d, shells: keepShells(d.shells, e.shells) }
        })
      }
      if ((e.kind === 'thread' && e.key === key) || e.kind === 'sessions' || (e.kind === 'outside' && sessionRef.type === 'outside')) void load()
    })
    return () => {
      off()
      void bridge.sessions.unwatch(sessionRef).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, key, load])

  // A run's new output counts as seen while its thread is on screen: not while Settings covers it, and again on Back.
  const run = data?.run ?? null
  const unseen = run !== null && run.hasOutput && run.outputSeenAt === null
  const covered = useCovered()
  useEffect(() => {
    if (run && unseen && !covered) void bridge.runs.markSeen(run.id).catch(() => {})
  }, [bridge, run?.id, unseen, covered]) // eslint-disable-line react-hooks/exhaustive-deps

  // Where Chad left off: read as the view opens (it remounts per session), and moved when the thread is back on screen
  // (the window shown and focused again, or Settings closed) with something new since, before that counts as seen.
  const onScreen = useAttended() && !covered
  const [leftOff, setLeftOff] = useState(() => readLeftOff(key))
  const items = data?.thread?.items ?? []
  const last = items.at(-1) ?? null
  const lastSize = last ? itemSize(last) : 0
  // The newest item, at its current size, counts as seen once Chad is at the end of the thread with it on screen.
  const seen = useRef(leftOff)
  const lastSeen = () => !last || (seen.current?.item === last.id && seen.current.size === lastSize)
  const noteSeen = () => {
    if (!onScreen || !atBottom.current || !last || lastSeen()) return
    seen.current = { item: last.id, size: lastSize }
    saveLeftOff(key, seen.current)
  }
  useEffect(() => {
    if (onScreen && !lastSeen()) setLeftOff(seen.current)
  }, [onScreen]) // eslint-disable-line react-hooks/exhaustive-deps
  const markAt = markBefore(leftOff, items)
  // Why the run failed, at the thread's end where Chad is looking: the header's Failed is at the top.
  const failure = run?.status === 'failed' && run.error ? run.error : null

  // Opens at the first of this run's approvals and questions, its top at the top of the view (the browser stops at the
  // end when what follows fits), else at the newest message; it stays at the end while Chad is there, and scrolled up, it
  // leaves him be. What the session waits on in its own app sits in the dock, always on screen.
  // The approvals the view opened on stay placed until Chad scrolls the thread, sends from the composer, or they are all
  // answered: what loads after the view opens (a thumbnail has no height until its image arrives) would otherwise push
  // them below the view. The browser's scroll anchoring does not cover it: at the end, it holds what is at the top of the
  // view, and what grows below that pushes the approval down.
  const pendingRef = useRef<HTMLElement>(null)
  // Null until the first read places the view.
  const holdFirst = useRef<boolean | null>(null)
  // Where the hold last put the view: a scroll that lands anywhere else is Chad's (a wheel, keys, find, VoiceOver).
  const heldAt = useRef<number | null>(null)
  const place = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    if (holdFirst.current && !pendingRef.current) holdFirst.current = false
    const first = holdFirst.current ? pendingRef.current : null
    if (first) {
      // `container`: only the thread scrolls, never what holds it (Chromium 140+; not yet in TypeScript's DOM types).
      first.scrollIntoView({ block: 'start', container: 'nearest' } as ScrollIntoViewOptions)
      heldAt.current = el.scrollTop
      atBottom.current = nearEnd(el)
    } else if (atBottom.current) el.scrollTop = el.scrollHeight
  }, [])
  useLayoutEffect(() => {
    if (!data) return
    holdFirst.current ??= pendingRef.current !== null
    place()
  }, [data, place])
  // A size change with no read (an image arriving, the window resized) keeps the same place.
  const contentRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const observer = new ResizeObserver(place)
    for (const el of [scrollRef.current, contentRef.current]) if (el) observer.observe(el)
    return () => observer.disconnect()
  }, [place])
  // What Chad sends shows at the end: the view follows it there, leaving the approvals it opened on.
  const followEnd = () => {
    holdFirst.current = false
    atBottom.current = true
  }
  useEffect(noteSeen, [last?.id, lastSize, onScreen]) // eslint-disable-line react-hooks/exhaustive-deps

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    if (holdFirst.current && Math.abs(el.scrollTop - (heldAt.current ?? el.scrollTop)) > 1) holdFirst.current = false
    atBottom.current = nearEnd(el)
    noteSeen()
  }

  // What turn-by-turn voice speaks; read once per thread read, not on every render.
  // Keyed on what it reads, so a shell command's streaming output does not redo it.
  const answer = useMemo(() => (data ? finalAnswer(data) : null), [data?.thread, data?.working]) // eslint-disable-line react-hooks/exhaustive-deps
  // The live step without what the thread just above it already says; redone only when either changes.
  const liveStep = useMemo(() => data?.step && unshownStep(data.step, data.thread?.items ?? []), [data?.step, data?.thread]) // eslint-disable-line react-hooks/exhaustive-deps

  // New Child Session: the composer switches to starting one under the card's top session, on that session's defaults.
  const [child, setChild] = useState<ChildDefaults | null>(null)
  const newSession = useAction()
  // The session's terminal panel, open across leaving the session and coming back; offered once its folder is known.
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const terminalOpen = openTerminals.has(key)
  const setTerminalOpen = (open: boolean) => {
    if (open) openTerminals.add(key)
    else openTerminals.delete(key)
    redraw()
  }
  const terminalReady = data?.folder != null
  // Wide or not as Settings says, unless this session was toggled in this window: then as it was left.
  const wide = wideSessions.get(key) ?? wideDefault
  const setWide = (next: boolean) => {
    wideSessions.set(key, next)
    redraw()
  }
  // Relative paths in the thread (images, file links) are where the session works now: a worktree it moved into.
  const pathsFolder = data?.workFolder ?? data?.folder ?? null
  // Starts as Fresh; `/clear` in the composer opens it too.
  const openChild = (top: SessionRef) => void newSession.run(async () => setChild(await bridge.sessions.childDefaults(top)))
  // The card's pin and done check share one action, so its error is always the latest of the two.
  const cardAction = useAction()
  const setCardDone = card?.onSetDone
  // The strip's Take over; its error shows with the bar's.
  const takeOver = useAction()
  const barError = newSession.error ?? cardAction.error ?? takeOver.error
  // The handoff sheet while open, with what it starts from and the composer text it copied (null when it took none).
  const [shiftSheet, setShiftSheet] = useState<(ShiftSource & { fromBox: string | null }) | null>(null)
  // Run as a shift: from a thread a shift can start from (Codex runs workers), on a provider that works on this Mac and
  // keeps more than one conversation (never the dot), never from a shift's own worker. Only from a run Orbit drives: a
  // shift links back to its source by that run (main resolves nothing else), so one handed off from a session Orbit only
  // observes would link to nothing, its thread with no strip and its brief with no way back.
  const worker = data?.run?.execution === 'shift' || shift?.link?.role === 'worker'
  const handsOff = !!data?.run && !!shift?.canStart && PROVIDER_TRAITS[data.provider].local && !PROVIDER_TRAITS[data.provider].oneConversation && !worker
  const runAsShift = (text: string) => {
    if (!data?.run) return
    const typed = text.trim()
    const asked = data.thread?.items.findLast((i) => i.kind === 'user')
    setShiftSheet({
      runId: data.run.id,
      folder: data.run.folder ?? (data.folder?.startsWith('/') ? data.folder : null),
      title: data.title,
      outcome: typed || (asked?.kind === 'user' ? asked.text : ''),
      fromBox: typed || null,
    })
  }

  const shellRunning = data?.shells.some((r) => r.running) ?? false
  // A run Orbit drives with a loop scheduled: Stop ends it, between its turns too.
  // Or one whose last Stop could not stop everything (a goal still active): Stop stays offered, to try again.
  const stopBetweenTurns = !!data?.run && !isObserved(data.run) && stopOwed(data.run, Date.now())
  // Stable, so the memoized command blocks keep their render while output streams.
  const stopShell = useCallback((runId?: string) => void bridge.sessions.stopShell(sessionRef, runId).catch(() => {}), [bridge, key]) // eslint-disable-line react-hooks/exhaustive-deps
  // `!cmd` from the composer and Run on an agent's shell block: the command runs in the session's folder and shows at
  // the thread's end at once; it starts no turn.
  const runShell = useCallback(
    async (command: string) => {
      await bridge.sessions.shell(sessionRef, command)
      followEnd()
    },
    [bridge, key], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const agent = runAgent(data?.run, bridge.runs, useModels().shown)

  // The dock's composer: starting a session under the card while New Child Session is open, else replying to this one.
  const reply = async (text: string, images: Attachment[], command?: string) => {
    const next = await (command === undefined ? bridge.sessions.reply(sessionRef, text, images) : bridge.sessions.reply(sessionRef, text, images, command))
    followEnd()
    // Main broadcasts `sessions` once the reply is sent, which re-reads this thread.
    if (sessionKey(next) !== key) moveTo(next)
  }
  const composerProps: SessionComposerProps | null = !data
    ? null
    : child
      ? {
          mode: {
            kind: 'start',
            child: { defaults: child, onCancel: () => setChild(null) },
            onStart: async (input, voice) => {
              const open = await opensStarted(bridge.settings, voice)
              const run = await bridge.sessions.start(input)
              // Run in background: back to replying here; the new session joins the card's tabs once the board lists it.
              if (!open) return setChild(null)
              const ref: SessionRef = { type: 'run', id: run.id }
              if (onStarted) onStarted(ref, outsideLine(input.text) || attachmentsTitle(input.images), voice)
              else onShow(ref)
            },
            folders: bridge.sessions.folders,
            chooseFolder: bridge.sessions.chooseFolder,
            checkFolder: bridge.sessions.checkFolder,
            settings: bridge.settings,
          },
          placeholder: 'Start a new child session in this card',
        }
      : {
          mode: {
            kind: 'reply',
            model: data.run?.model ?? null,
            provider: data.provider,
            folder: data.folder,
            onReply: reply,
            // Only where shell commands run beside the session (`data.shell`): elsewhere no `!cmd`.
            ...(data.shell ? { onShell: runShell, warmShell: () => void bridge.sessions.warmShell().catch(() => {}) } : {}),
            // An Orbit run on a catalog model can change effort (and speed, on a model with fast mode) mid-session; a
            // change applies from the next turn.
            ...(agent ? { agent } : {}),
            session: sessionRef,
            answer,
            // Replies still queued or held count too: the one just sent is the first Up recalls.
            prompts: () =>
              threadPrompts(data.thread?.items ?? [], [...data.queued.map((q) => shellsOf(q.id, q.text).text), ...data.held.map((h) => h.text)]),
            cost: { own: data.cost, sides: sideCosts },
            // The run's own list (absolute, as main saved it). Only a run Orbit drives carries extra folders: an outside
            // session gets them once Orbit runs it.
            extraFolders: data.run?.extraFolders ?? [],
            // Never on a shift worker: it runs in its own workspace only, so folders saved there would never reach it.
            ...(data.run && !worker
              ? {
                  editFolders: {
                    runFolder: data.run.folder,
                    save: (folders: string[]) => bridge.sessions.setExtraFolders(sessionRef, folders),
                    recent: bridge.sessions.folders,
                    choose: bridge.sessions.chooseFolder,
                  },
                }
              : {}),
            ...(parent ? { onClear: () => openChild(parent) } : {}),
            ...(handsOff ? { onRunAsShift: runAsShift } : {}),
          },
          // Stop interrupts the agent's turn while one runs, or ends a loop it scheduled (which fires between turns too);
          // otherwise it stops the shell commands running here.
          working: data.working || stopBetweenTurns || shellRunning,
          stopping: !!data.run?.stopping,
          onStop: !data.stoppable
            ? undefined
            : (data.working || stopBetweenTurns || data.run?.stopping) && data.run
              ? () => void bridge.runs.interrupt(data.run!.id).catch(() => {})
              : shellRunning
                ? () => stopShell()
                : undefined,
          // Blocked too while the run's Stop is under way (its reply mode says Stopping; main refuses a send then).
          blocked: data.reply.mode === 'blocked' ? data.reply.message : null,
          note: data.reply.mode !== 'blocked' ? data.reply.message : null,
          draft,
          // A reply to a worker Orbit still drives takes its item over (main's beforeContinue): the box says so.
          ...(worker && shift?.item && canTakeOver(shift.item) ? { placeholder: 'Reply to take over' } : {}),
        }

  const open = data?.pending.filter((p) => p.state === 'open') ?? []
  // The question the session's last turn ended on, while the composer replies to it (not while it starts a child).
  const nextStep = child ? undefined : data?.thread?.ask
  // A link that does not open says why under the thread; each click tries again and clears the last failure.
  const [linkError, setLinkError] = useState<string | null>(null)
  const lastLink = useRef(0)
  const openLink = useCallback(
    (href: string, folder: string | null) => {
      const mine = ++lastLink.current
      setLinkError(null)
      // Only the latest click's failure shows: a slow earlier one does not overwrite it.
      bridge.openLink(href, folder).catch((err: unknown) => mine === lastLink.current && setLinkError(errorMessage(err)))
    },
    [bridge],
  )
  // Run on an agent's shell block: the command runs in the session's folder as if Chad typed `!` and it, its output
  // following at the thread's end; a command that will not start says why under the thread.
  const [runError, setRunError] = useState<string | null>(null)
  const lastRun = useRef(0)
  const runCommand = useCallback(
    (command: string) => {
      const mine = ++lastRun.current
      setRunError(null)
      // Only the latest Run's failure shows, as with links.
      runShell(command).catch((err: unknown) => mine === lastRun.current && setRunError(errorMessage(err)))
    },
    [runShell],
  )
  // Another session's thread does not show this one's failed command.
  useEffect(() => setRunError(null), [key])

  return (
    // The viewer steps through every image on the page: the thread's, and those in the cards waiting on Chad.
    <div className={styles.view} data-image-scope="" data-wide={wide || undefined}>
      <div className={styles.bar}>
        <div className={styles.measure}>
          <div className={styles.topRow}>
            <Button hierarchy="ghost" size="xs" startIcon={<ArrowLeft />} onClick={onBack}>
              {backTo}
            </Button>
            {parent && (
              <HoverTooltip content="New child session" focusable={false}>
                <Button
                  hierarchy="ghost"
                  size="xs"
                  iconOnly
                  startIcon={<Plus />}
                  aria-label="New child session"
                  className={ACCENT_ICON}
                  disabled={newSession.busy || child !== null}
                  onClick={() => openChild(parent)}
                />
              </HoverTooltip>
            )}
            {/* Hidden in place until the session's folder is known, so the buttons beside it never move. */}
            <HoverTooltip content={terminalOpen ? 'Hide terminal' : 'Terminal'} focusable={false}>
              <Button
                hierarchy="ghost"
                size="xs"
                iconOnly
                startIcon={<SquareTerminal />}
                aria-label="Terminal"
                aria-pressed={terminalOpen}
                className={terminalReady ? ACCENT_ICON : `${ACCENT_ICON} ${styles.hiddenInPlace}`}
                tabIndex={terminalReady ? undefined : -1}
                aria-hidden={terminalReady ? undefined : true}
                onClick={() => setTerminalOpen(!terminalOpen)}
              />
            </HoverTooltip>
            <HoverTooltip content={wide ? 'Standard width' : 'Wide'} focusable={false}>
              <Button
                hierarchy="ghost"
                size="xs"
                iconOnly
                startIcon={<MoveHorizontal />}
                aria-label="Wide"
                aria-pressed={wide}
                className={ACCENT_ICON}
                onClick={() => setWide(!wide)}
              />
            </HoverTooltip>
            {card && (
              <>
                <PinButton
                  title={card.pinTitle ?? data?.title ?? 'this session'}
                  pinned={card.pinned}
                  disabled={cardAction.busy}
                  onToggle={() => void cardAction.run(() => card.onPin(!card.pinned))}
                  accent
                />
                {setCardDone && (
                  <DoneCheck
                    done={card.done}
                    disabled={cardAction.busy}
                    onToggle={() => void cardAction.run(() => setCardDone(!card.done))}
                    accent
                  />
                )}
              </>
            )}
          </div>
          {shift?.link && (
            <ShiftStrip
              link={shift.link}
              canTakeOver={shift.item !== null && canTakeOver(shift.item)}
              busy={takeOver.busy}
              onView={shift.onView}
              onTakeOver={() => void takeOver.run(() => bridge.shifts.takeOver(shift.link!.itemId))}
            />
          )}
          {barError && (
            <Text variant="body-sm" tone="system-destructive" role="alert">
              {barError}
            </Text>
          )}
        </div>
      </div>
      {shiftSheet && (
        <ShiftSheet
          bridge={bridge}
          source={shiftSheet}
          onClose={() => setShiftSheet(null)}
          onConfirmed={() => {
            // The composer's text, handed off as the outcome, is the shift's now: it leaves the box (its files stay). Any
            // text typed since, or an outcome from elsewhere, stays where it is.
            if (draft && shiftSheet.fromBox !== null && draft.text.trim() === shiftSheet.fromBox) updateDraft(draft, { text: '' })
            setShiftSheet(null)
          }}
        />
      )}
      <div ref={scrollRef} className={styles.scroll} onScroll={onScroll}>
        <div ref={contentRef} className={styles.measure}>
          {loadError && (
            <Text variant="body-sm" tone="system-destructive" role="alert">
              {loadError}
            </Text>
          )}
          {/* Keyed by session: an edit open or an Orbit-only note does not carry over to another session. */}
          {data && <Header key={key} bridge={bridge} data={data} />}
          {data?.thread === null && (
            <Text variant="body-sm" tone="tertiary">
              Orbit cannot read this session's record
            </Text>
          )}
          {data && (data.thread || data.shells.length > 0 || failure || data.step) && (
            <ol className={styles.items} aria-label="Thread">
              {data.thread?.items.map((item) => (
                <Fragment key={item.id}>
                  {item.id === markAt && <LeftOffMark />}
                  <Item item={item} provider={data.provider} folder={pathsFolder} onOpenLink={openLink} onRunCommand={data.shell ? runCommand : undefined} />
                </Fragment>
              ))}
              {failure && (
                <li>
                  <Text variant="body-sm" tone="system-destructive" as="p" className={styles.failure}>
                    {failure}
                  </Text>
                </li>
              )}
              {/* Commands Chad ran here that his next message has not carried yet, after everything recorded. */}
              {data.shells.map((r) => (
                <li key={r.id}>
                  <RunBlock run={r} onStop={stopShell} />
                </li>
              ))}
              {/* While the turn runs, what the agent is on now, where its work ends: after everything recorded, ahead of
                  the replies still waiting to go in. */}
              {liveStep && <LiveStatus provider={data.provider} step={liveStep} />}
            </ol>
          )}
          {data?.queued.map((q) => {
            // A queued reply carries the shell commands Chad ran ahead of his words: they show as commands.
            const { shells, text } = shellsOf(q.id, q.text)
            return (
              <PendingUserMessage
                key={q.id}
                label="Queued message"
                before={shells.map((sh) => (
                  <ShellBlock key={sh.id} command={sh.command} stdout={sh.stdout} stderr={sh.stderr} />
                ))}
                files={q.files}
                text={text}
                note="Queued: the session reads it when its current step ends"
              />
            )
          })}
          {data?.held.map((held, i) => (
            <PendingUserMessage
              key={i}
              label="Held reply"
              before={held.shells.map((r) => (
                <RunBlock key={r.id} run={r} />
              ))}
              images={held.images}
              imageUrl={bridge.attachments.url}
              text={held.text}
              tone={held.error ? 'system-destructive' : 'tertiary'}
              note={
                held.error
                  ? `Not sent: ${held.error}`
                  : // Behind one that failed, an entry goes only once that one does (Send again).
                    data.held[0]?.error
                    ? 'Waits for the failed reply above'
                    : data.reply.mode === 'hold'
                      ? data.reply.message
                      : data.run
                        ? 'Waits for the turn before it to end'
                        : 'Sending'
              }
            >
              {held.error && i === 0 && (
                <Button hierarchy="ghost" size="xs" onClick={() => void bridge.sessions.retryHeld(sessionRef).catch(() => {})}>
                  Send again
                </Button>
              )}
            </PendingUserMessage>
          ))}
          {/* A message of Chad's Orbit cannot confirm reached the session (a dot post that failed), with Send again and
              Dismiss (DeliveryActions). */}
          {data?.delivery && data.run && (
            <PendingUserMessage
              key={data.delivery.seq}
              label="Not sent"
              images={data.delivery.images}
              imageUrl={bridge.attachments.url}
              text={data.delivery.text}
              tone="system-destructive"
              note="Orbit cannot confirm this was delivered"
            >
              <DeliveryActions
                canResend={data.delivery.canResend}
                onResolve={(action) => bridge.runs.resolveDelivery(data.run!.id, action, data.delivery!.seq)}
              />
            </PendingUserMessage>
          )}
          {linkError && (
            <Text variant="body-sm" tone="system-destructive" role="alert">
              {linkError}
            </Text>
          )}
          {data?.blockedFolders && <FolderAccessNotice folders={data.blockedFolders} onOpenSettings={() => bridge.openPrivacySettings()} />}
          {runError && (
            <Text variant="body-sm" tone="system-destructive" role="alert">
              {runError}
            </Text>
          )}
          {open.length > 0 && (
            <section ref={pendingRef} aria-label="Approvals" className={styles.pending}>
              {open.map((p) => (
                <PendingCard key={p.id} pending={p} folder={pathsFolder} onAnswer={(answer) => bridge.pending.answer(p.id, answer)} />
              ))}
            </section>
          )}
        </div>
      </div>
      {composerProps && (
        <div className={styles.dock}>
          <div className={styles.measure}>
            {data && (data.approvals.length > 0 || nextStep) && (
              // What the session waits on where it runs, answered from here, right above the composer: its tool approvals,
              // then the question its last turn ended on in its app's next-step box, with its one-tap answers.
              <section aria-label="Waiting on you in the session" className={styles.dockApprovals}>
                {data.approvals.map((a) => (
                  <OutsideApprovalCard
                    key={a.id}
                    approval={a}
                    onAnswer={(answer, sawFull) => bridge.approvals.answer(a.id, answer, sawFull)}
                    loadFull={() => bridge.approvals.full(a.id)}
                  />
                ))}
                {nextStep && (
                  <NextStepCard
                    key={nextStep.id}
                    ask={nextStep}
                    onPick={(label) => reply(label, [])}
                    disabled={data.reply.mode === 'blocked'}
                    held={data.reply.mode === 'hold'}
                    folder={pathsFolder}
                  />
                )}
              </section>
            )}
            {data?.tasks && !child && <TaskList key={`${key}:tasks`} tasks={data.tasks} />}
            <SessionComposer key={child ? `${key}:new` : key} {...composerProps} voice={bridge} />
          </div>
        </div>
      )}
      {terminalOpen && terminalReady && data && (
        <TerminalPanel
          key={key}
          bridge={bridge}
          sessionRef={sessionRef}
          terminalKey={terminalKey(data.run?.id ?? null, sessionRef)}
          agent={data.run?.nativeRef && isCliProvider(data.provider) ? AGENT_TERMINAL_TITLE[data.provider] : null}
          onHide={() => setTerminalOpen(false)}
        />
      )}
    </div>
  )
}

/** The sessions whose terminal panel is open in this window, so it stays open across leaving and coming back. */
const openTerminals = new Set<string>()
/** The sessions toggled wide or not in this window, each kept as left; the others follow Settings' Session width. */
const wideSessions = new Map<string, boolean>()

/**
 * Title, where it runs, what it is doing, and the ways out: the app it lives in and the terminal command. A renamable
 * session's title is a button that turns into a field at the same type size (Enter or leaving it saves, Escape cancels),
 * with one quiet line under it while the name is on its way to the session's app (syncLine).
 */
function Header({ bridge, data }: { bridge: OrbitBridge; data: SessionThread }) {
  const { run, busy, error } = useAction()
  // Why the last rename stayed in Orbit (the app has no copy of the session, or takes no names); said only until the
  // next rename.
  const [orbitOnly, setOrbitOnly] = useState<string | null>(null)
  const edit = useInlineEdit(data.title, (title) =>
    void run(async () => {
      setOrbitOnly(null)
      const reach = await bridge.sessions.rename(data.ref, title)
      setOrbitOnly(reach.orbitOnly ? reach.why : null)
    }),
  )
  const command = data.resumeCommand
  const sync = syncLine(data, orbitOnly)
  const folders = data.folder ? folderSummary(data.folder, data.extraFolders) : null
  return (
    <header className={styles.header}>
      <div className={styles.titleRow}>
        <span className={styles.host}>
          {data.worktree && <WorktreeBadge worktree={data.worktree} size={16} />}
          <HostBadge provider={modelRoute(data.run?.model, data.provider) ?? data.provider} size={16} />
        </span>
        <TicketChip tickets={data.tickets} />
        {edit.editing ? (
          <Input
            className={styles.titleField}
            aria-label="Session name"
            maxLength={SESSION_TITLE_MAX}
            onFocus={(e) => e.target.select()}
            {...edit.inputProps}
          />
        ) : (
          <Text variant="heading-h3" as="h1" className={styles.title}>
            {data.renamable ? (
              <button type="button" className={styles.rename} disabled={busy} onClick={edit.begin}>
                {data.title}
              </button>
            ) : (
              data.title
            )}
          </Text>
        )}
        {data.opensIn && (
          <HoverTooltip content={`Open in ${PROVIDER_LABEL[data.opensIn]}`} focusable={false}>
            <Button
              hierarchy="ghost"
              size="sm"
              iconOnly
              startIcon={<ArrowUpRight />}
              aria-label={`Open in ${PROVIDER_LABEL[data.opensIn]}`}
              onClick={() => void run(() => bridge.outside.open(data.ref.id))}
            />
          </HoverTooltip>
        )}
      </div>
      {sync && (
        <Text variant="body-sm" tone={sync.failed ? 'system-destructive' : 'tertiary'} as="p" className={styles.meta}>
          {sync.text}
        </Text>
      )}
      <Text variant="body-sm" tone="tertiary" as="p" className={styles.meta}>
        <Text variant="body-sm" tone={data.status.tone} as="span">
          {data.status.text}
        </Text>
        {folders && (
          <span title={folders.title}>
            {' · '}
            {folders.label}
          </span>
        )}
        {data.git && (
          <>
            {' · '}
            <GitChip git={data.git} density="header" />
          </>
        )}
      </Text>
      {command && <ResumeCommand command={command} lead="Resume it in a terminal:" />}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </header>
  )
}

/**
 * Where a rename stands with the session's app, when there is something to say: queued until the session is next open
 * there, being sent, failed with why, or (right after a rename that stayed in Orbit) kept in Orbit only, with the reason
 * the rename returned.
 */
function syncLine(data: Pick<SessionThread, 'provider' | 'sync'>, orbitOnly: string | null): { text: string; failed: boolean } | null {
  const app = PROVIDER_LABEL[data.provider]
  const { sync } = data
  if (sync?.state === 'queued') return { text: `Syncs to ${app} when the session is next open`, failed: false }
  if (sync?.state === 'sending') return { text: `Renaming in ${app}…`, failed: false }
  if (sync?.state === 'failed') return { text: sync.error ? `Not renamed in ${app}: ${sync.error}` : `Not renamed in ${app}`, failed: true }
  if (orbitOnly !== null) return { text: `Renamed in Orbit only: ${orbitOnly}`, failed: false }
  return null
}

/**
 * A re-read thread with each item that did not change (same id, same content) kept as the object already shown, so
 * the memoized Item skips it.
 */
function reconcile(prev: SessionThread | null, next: SessionThread): SessionThread {
  if (!prev?.thread || !next.thread) return next
  const shown = new Map(prev.thread.items.map((item) => [item.id, item]))
  const items = next.thread.items.map((item) => {
    const old = shown.get(item.id)
    return old && sameItem(old, item) ? old : item
  })
  return { ...next, thread: { ...next.thread, items } }
}

/** Commands as main sent them, each one that did not change kept as the object already shown, so its RunBlock skips. */
function keepShells(prev: ShellRun[], next: ShellRun[]): ShellRun[] {
  const shown = new Map(prev.map((r) => [r.id, r]))
  return next.map((r) => {
    const old = shown.get(r.id)
    return old && (Object.keys(r) as (keyof ShellRun)[]).every((k) => old[k] === r[k]) ? old : r
  })
}

function sameItem(a: ThreadItem, b: ThreadItem): boolean {
  if (a.kind === 'tools' || b.kind === 'tools') {
    return a.kind === 'tools' && b.kind === 'tools' && sameCalls(a.calls, b.calls)
  }
  if (a.kind === 'shell' || b.kind === 'shell') {
    return a.kind === 'shell' && b.kind === 'shell' && a.command === b.command && a.stdout === b.stdout && a.stderr === b.stderr
  }
  if (a.kind === 'user' && b.kind === 'user') {
    if ((a.images?.length ?? 0) !== (b.images?.length ?? 0) || a.imagesOmitted !== b.imagesOmitted) return false
    if ((a.files?.length ?? 0) !== (b.files?.length ?? 0)) return false
  }
  if (a.kind === 'assistant' && b.kind === 'assistant' && (a.files ?? []).join('\n') !== (b.files ?? []).join('\n')) return false
  return a.kind === b.kind && a.text === b.text && a.at === b.at
}

const sameCalls = (a: ThreadToolCall[], b: ThreadToolCall[]): boolean =>
  a.length === b.length && a.every((c, i) => c.name === b[i]!.name && c.summary === b[i]!.summary)

/** One thread entry. Memoized: reconcile keeps an unchanged item's object across re-reads, so it does not re-render. */
const Item = memo(function Item({
  item,
  provider,
  folder,
  onOpenLink,
  onRunCommand,
}: {
  item: ThreadItem
  provider: Provider
  /** Where the session works now, where a relative file link in a message is (`src/a.ts`). */
  folder: string | null
  onOpenLink(href: string, folder: string | null): void
  onRunCommand?: ((command: string) => void) | undefined
}) {
  if (item.kind === 'tools') return <Tools item={item} provider={provider} folder={folder} />
  // Orbit's own line (a speed notice), quieter than the agent's words, where it happened.
  if (item.kind === 'notice') {
    return (
      <li>
        <Text variant="body-sm" tone="tertiary" role="note">
          {item.text}
        </Text>
      </li>
    )
  }
  if (item.kind === 'shell') {
    return (
      <li>
        <ShellBlock command={item.command} stdout={item.stdout} stderr={item.stderr} />
      </li>
    )
  }
  if (item.kind === 'user') {
    // Chad's own words show as he typed them, as both apps show them, with the files he attached above them: the
    // images, then the other files by name.
    return (
      <li className={styles.user}>
        <div className={styles.userMessage}>
          {item.images && item.images.length > 0 && <ImageRow urls={item.images} className={styles.endImages} />}
          {item.imagesOmitted ? (
            <Text variant="body-sm" tone="tertiary">
              {item.imagesOmitted === 1 ? 'Image not shown' : `${item.imagesOmitted} images not shown`}
            </Text>
          ) : null}
          {item.files && item.files.length > 0 && <FileChips names={item.files} className={styles.endImages} />}
          <UserText text={item.text} />
        </div>
      </li>
    )
  }
  // The agent's words, then the files it sent with them by name (the ChatGPT dot's attachments).
  return (
    <li>
      <Markdown text={item.text} folder={folder} onOpenLink={onOpenLink} onRunCommand={onRunCommand} />
      {item.files && item.files.length > 0 && <FileChips names={item.files} className={styles.agentFiles} />}
    </li>
  )
})

/**
 * A message of Chad's the thread does not hold yet (queued, held, or not sent), after it, under `label`: what goes ahead
 * of it (`before`: the commands he ran), its files and words, a `note` on where it stands, then what he can do about it.
 */
function PendingUserMessage({
  label,
  before,
  images,
  imageUrl,
  files,
  text,
  note,
  tone = 'tertiary',
  children,
}: {
  label: string
  before?: ReactNode
  images?: StoredAttachment[]
  imageUrl?: ImageUrl
  files?: string[] | undefined
  text: string | null | undefined
  note: string
  tone?: 'tertiary' | 'system-destructive'
  children?: ReactNode
}) {
  return (
    <section aria-label={label} className={styles.replySection}>
      {before}
      <div className={styles.user}>
        <div className={styles.userMessage}>
          {images && images.length > 0 && imageUrl && <SentAttachments images={images} url={imageUrl} className={styles.endImages} />}
          {files && files.length > 0 && <FileChips names={files} className={styles.endImages} />}
          <UserText text={text} />
          <Text variant="body-xs" tone={tone} as="p" className={styles.replyNote}>
            {note}
          </Text>
          {children}
        </div>
      </div>
    </section>
  )
}

/**
 * Chad's words on the composer's surface, without the blank lines around them (a first line's indent stays, as he typed
 * it); nothing when he sent only files.
 */
export function UserText({ text }: { text: string | null | undefined }) {
  const trimmed = text?.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd()
  if (!trimmed) return null
  return (
    <Text variant="body-md" tone="inherit" className={styles.userText}>
      {trimmed}
    </Text>
  )
}

/** The line above what came after Chad was last here, labelled in the empty gutter left of the thread. */
function LeftOffMark() {
  return (
    <li className={styles.leftOff} aria-label="Where you left off">
      <Text variant="body-xs" tone="inherit" as="span" className={styles.leftOffLabel}>
        Where you left off
        <ArrowRight size={14} aria-hidden />
      </Text>
    </li>
  )
}

/**
 * The local images a run of tool calls read or viewed (Claude's Read, Codex's view_image, Antigravity's read_file of
 * an image), each by its file's path (filePath: one cut short names no file, so it shows none). A thumbnail loads a
 * path as a link (`#` and `?` end it, `%` escapes), so a path holding one of those, which would name another file or
 * none, shows nothing rather than the wrong image.
 */
function viewedImages(views: ToolView[], folder: string | null): LocalImageRef[] {
  return views.flatMap((v) => {
    const path = v.kind === 'read' ? filePath(v) : null
    return (path && !/[#?%]/.test(path) && localImageRef(path, folder)) || []
  })
}

/**
 * Tool calls between two texts, as the session's own app shows them: one quiet line in its words ("Read 2 files, ran
 * 1 command" for Claude, "Explored 3 files, 1 search" for Codex) that opens to one line per call (its verb and target).
 */
function Tools({ item, provider, folder }: { item: Extract<ThreadItem, { kind: 'tools' }>; provider: Provider; folder: string | null }) {
  const [open, setOpen] = useState(false)
  const views = useMemo(() => item.calls.map((c) => toolView(provider, c)), [item.calls, provider])
  const summary = useMemo(() => toolsSummary(provider, views), [provider, views])
  const images = useMemo(() => viewedImages(views, folder), [views, folder])
  return (
    <li className={styles.tools}>
      <button type="button" className={styles.fold} aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} aria-hidden className={open ? styles.chevronOpen : styles.chevron} />
        <Text variant="body-sm" tone="tertiary" as="span">
          {summary}
        </Text>
      </button>
      {/* The images the agent looked at, shown without opening the line: what it saw is often what it asks about. */}
      <LocalImageRow images={images} small className={styles.viewed} />
      {open && (
        <ul className={styles.calls} aria-label="Tools">
          {views.map((v, i) => (
            <li key={i} className={styles.call}>
              <ToolIcon view={v} />
              <Text variant="body-sm" tone="inherit" as="span" className={styles.callName}>
                {v.label}
              </Text>
              <Text variant="body-sm" tone="inherit" as="span" className={styles.mono} title={v.target}>
                {v.target}
              </Text>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}
