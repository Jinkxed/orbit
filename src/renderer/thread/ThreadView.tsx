import { activeTheme, onThemeChange } from '../theme/core'
import { readingPosition, restoreReadingPosition } from './readingPosition'
import { ConversationPicker } from '../AppearanceButton'
import { TrackerSessionSettings } from '../TrackerSettings'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { SearchButton } from '../search/SearchButton'
import { Button, HStack, HoverTooltip, Input, Text } from '@orbit/design-system'
import { ArrowRight, ArrowUpRight, ChevronRight, MoveHorizontal, Plus, SquareTerminal } from 'lucide-react'
import { Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { contextualReplyText } from '../../shared/contextualReply'
import { housekeepingSetting } from '../../shared/housekeeping'
import { errorMessage } from '../../shared/errors'
import { modelRoute } from '../../shared/models'
import { runAgent } from '../composer/RunSettings'
import { isObserved, isOrbitDriven, outsideLine } from '../../shared/outside'
import { stopOwed } from '../../shared/status'
import type { ShellRun } from '../../shared/shell'
import type { SessionCost } from '../../shared/cost'
import { SESSION_TITLE_MAX, sessionKey, shellsOf } from '../../shared/thread'
import { AGENT_TERMINAL_TITLE, terminalKey } from '../../shared/terminal'
import { TerminalPanel } from '../terminal/TerminalPanel'
import type { ChildDefaults, SessionRef, SessionThread, ThreadItem } from '../../shared/thread'
import { applyThreadChanges, threadChanges } from '../../shared/threadChanges'
import { isCliProvider } from '../../shared/types'
import type { ChangeEvent, OrbitBridge, Provider, SessionHit } from '../../shared/types'
import { HOST_COLOR, HostBadge, WorktreeBadge } from '../board/brands'
import { DoneCheck, PinButton, StatusLabel } from '../board/status'
import { folderSummary } from '../board/folders'
import { GitChip } from '../board/GitChip'
import { TicketChip } from '../board/TicketChip'
import type { Visit } from '../state/history'
import { Previews } from './Previews'
import { StatusLines } from '../state/signals'
import { draftFor, updateDraft, moveDraft, type Drafts } from '../composer/drafts'
import { threadPrompts } from '../composer/promptHistory'
import { ManagedScheduleCard } from '../composer/ManagedScheduleCard'
import { StartProposalCards } from '../composer/StartProposalCard'
import { SessionComposer } from '../composer/SessionComposer'
import type { SessionComposerProps } from '../composer/SessionComposer'
import { opensStarted, PROVIDER_LABEL } from '../composer/send'
import { DeliveryActions } from './DeliveryActions'
import { PendingCard } from './PendingCard'
import { SessionCopyActions } from './SessionCopyActions'
import { useAttended } from '../state/attended'
import { useAction } from '../state/useAction'
import { useInlineEdit } from '../state/useInlineEdit'
import type { VoiceStart } from '../views'
import { finalAnswer } from '../voice/finalAnswer'
import { useVoiceFollow } from '../voice/VoiceProvider'
import { itemSize, leftOffWriter, markBefore, readLeftOff, type LeftOff } from './leftOff'
import { LiveStatus, unshownStep } from './LiveStatus'
import { Markdown } from './Markdown'
import { NextStepCard } from './NextStepCard'
import { OutsideApprovalCard } from './OutsideApprovalCard'
import { RunBlock, ShellBlock } from './ShellBlock'
import { FileChips, ImageRow, SentAttachments, type ImageUrl } from './SentAttachments'
import { FolderAccessNotice } from './FolderAccessNotice'
import { attachmentsTitle, type Attachment, type StoredAttachment } from '../../shared/attachments'
import { TaskList, type JobOpener } from './TaskList'
import { historyPages, PAGE_SIZE, type HistoryPage } from './historyPages'
import composerStyles from '../composer/SessionComposer.module.css'
import styles from './ThreadView.module.css'
import { ToolIcon } from './ToolIcon'
import { filePath, toolsSummary, toolView } from './toolViews'
import type { ToolView } from './toolViews'
import { LocalImageRow, RefreshImages, ShowAllImageHistory } from './LocalImages'
import { localImageRef } from '../../shared/localImages'
import type { LocalImageRef } from '../../shared/localImages'
import { visibleReads } from '../state/visibleReads'
import { sameData } from '../state/shareRows'
import { useCovered } from '../state/covered'
import { useModels } from '../state/useModels'
import type { ShiftLink } from '../../shared/shifts'
import { ShiftStrip } from '../shifts/ShiftLinks'
import { useThreadHistory } from './useThreadHistory'
import { isTextField } from '../textField'


/** Within this many pixels of the end counts as at the bottom: new messages keep the view pinned there. */
const BOTTOM_SLACK = 48
export const nearEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK

const tailSeen = (place: LeftOff | null, tail: ThreadItem | null | undefined) =>
  !tail || (place?.item === tail.id && place.size === itemSize(tail))

type ThreadSearchMessage = NonNullable<SessionHit['message']>

export interface ThreadViewProps {
  bridge: OrbitBridge
  visit?: Visit
  sessionRef: SessionRef
  /** The thread actually displayed, including an outside link resolved to a filed run. */
  onVisit?(id: string, link: string | null): void
  /** One Search selection. A new object can jump again in the same session. */
  searchMessage?: ThreadSearchMessage
  onSearchMessageHandled?(message: ThreadSearchMessage): void
  onOpenJob?: JobOpener | undefined
  /** Shows another session: the run a reply continues in (an outside session Orbit now drives). */
  onShow(ref: SessionRef): void
  /** The top session of the board card this one sits on, which New Child Session starts under; null (no button) when on none. */
  parent?: SessionRef | null
  parentTitle?: string | null
  /**
   * A session New Child Session started, with its prompt as its title until the board lists it; shows it like onShow.
   * `voice` when it was started by voice and voice carries on there.
   */
  onStarted?(ref: SessionRef, title: string, voice: VoiceStart | undefined, top: string): void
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
  sideReviews?: readonly { id: string; title: string }[]
  /** Whether the thread opens wide (Settings' Session width) until this session's own toggle says otherwise. */
  wideDefault?: boolean
  /** This session's shift; none: no strip, no Add to a shift. */
  shift?: ThreadShift | null
}

export interface ThreadShift {
  /** The session's shift link (its board row's): an item's own session, or the thread work was added from; null when none. */
  link: ShiftLink | null
  /** Shows a run's brief on the Shifts tab. */
  onView(shiftRunId: string): void
  /** Shows the Shifts tab (after Add to a shift). */
  onOpenShifts(): void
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
export function ThreadView({ bridge, visit, sessionRef, onVisit, searchMessage, onSearchMessageHandled, onOpenJob, onShow, parent = null, parentTitle = null, onStarted, card = null, opened = false, drafts, sideCosts, sideReviews = [], wideDefault = false, shift = null }: ThreadViewProps) {
  const key = sessionKey(sessionRef)
  const draft = useMemo(() => drafts && draftFor(drafts, key), [drafts, key])
  const [snapshot, setSnapshot] = useState<{ data: SessionThread; revision: number } | null>(null)
  const data = snapshot?.data ?? null
  const refreshRevision = useRef(0)
  const readingThread = useRef(false)
  const waitingForSearch = useRef(false)
  const [searchRead, setSearchRead] = useState(0)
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

  useEffect(() => {
    let active = true
    let pending = false
    const read = threadReader(bridge.sessions, sessionRef)
    let asOpened = opened
    let resumeAt: { revision: number; place: LeftOff | null } | undefined
    const reads = visibleReads(() => { resumeAt = { revision: refreshRevision.current + 1, place: seen.current } })
    let last: SessionThread | undefined
    let resolvedRun: string | null | undefined
    let quietTimer: ReturnType<typeof setTimeout> | undefined
    let driven = false
    let hintsInvalidatedAt = 0
    let reading: Map<string, ShellChange> | null = null
    const refresh = async () => {
      refreshRevision.current++
      pending = true
      if (reading) return
      const during = new Map<string, ShellChange>()
      reading = during
      readingThread.current = true
      // Combine broadcasts in the same turn and let a discarded effect clean up before starting its first read.
      await Promise.resolve()
      while (active && pending) {
        if (document.hidden) {
          reads.request(refresh)
          break
        }
        pending = false
        const revision = refreshRevision.current
        const options = asOpened ? { opened: true } : undefined
        asOpened = false
        try {
          const next = await read(options)
          if (!active) return
          resolvedRun = next.run?.id ?? null
          if (resumeAt && revision >= resumeAt.revision) {
            // The first new output can now arrive after focus returns. Preserve the pre-hide marker.
            const tail = next.thread?.items.at(-1)
            if (!tailSeen(resumeAt.place, tail)) setLeftOff(resumeAt.place)
            resumeAt = undefined
          }
          clearTimeout(quietTimer)
          if (next.quietAt && next.reply.mode === 'hold') {
            quietTimer = setTimeout(() => reads.request(refresh), Math.max(0, next.quietAt - Date.now()))
          }
          driven = !!next.run && !isObserved(next.run)
          // Show each completed snapshot while broadcasts keep arriving. Shell storage can belong to a filed run.
          const latest = during.get(next.shellsKey)
          // Full broadcasts can include an unchanged thread. The reader shares unchanged item arrays,
          // so comparing the rest never walks the transcript. Unseen output still needs its revision.
          const unchanged = last && last.thread?.items === next.thread?.items && sameData(last, next)
          last = latest || revision < hintsInvalidatedAt ? undefined : next
          if (!latest && unchanged && !(next.run?.hasOutput && next.run.outputSeenAt === null) &&
              !next.run?.outside?.jobs.some((job) => job.kind === 'loop' && job.until)) {
            during.clear()
            continue
          }
          setSnapshot((prev) => {
            const shells = keepShells(prev?.data.shells ?? [], latest ? applyShells(next.shells, latest) : next.shells)
            return { data: { ...next, shells, ...(revision < hintsInvalidatedAt ? { contextualReply: undefined } : {}) }, revision }
          })
          setLoadError(null)
        } catch (err) {
          last = undefined
          if (active && !pending) setLoadError(errorMessage(err))
        }
        during.clear()
      }
      reading = null
      if (active) {
        readingThread.current = false
        if (waitingForSearch.current) setSearchRead(n => n + 1)
      }
    }

    setSnapshot(null)
    setLoadError(null)
    const off = bridge.onChange((e) => {
      if (!active) return
      // A reply held for this session went out: the view (and voice) follows it to the run now driving it, if it moved,
      // and voice awaits the answer to the text that went out (held replies go out joined as one message).
      if (e.kind === 'thread' && e.key === key && e.movedTo) {
        if (sessionKey(e.movedTo) !== key) {
          active = false
          refreshRevision.current++
          reading?.clear()
          return moveTo(e.movedTo, e.sent)
        }
        if (e.sent !== undefined) voiceFollow(e.movedTo, e.sent)
      }
      // Shell commands change only themselves: no re-read of the record while their output streams.
      if (e.kind === 'shells') {
        if (last?.shellsKey === e.key) last = undefined
        const buffered = reading?.get(e.key)
        reading?.set(e.key, buffered && !buffered.outputOnly && e.outputOnly
          ? { ...buffered, shells: applyShells(buffered.shells, e) } : e)
        return setSnapshot((s) => s && e.key === s.data.shellsKey
          ? { ...s, data: { ...s.data, shells: applyShells(s.data.shells, e) } } : s)
      }
      // Retire the hint immediately while a record or setting change is being read.
      if ((e.kind === 'settings' && housekeepingSetting(e.key)) || (e.kind === 'thread' && e.key === key) ||
        (e.kind === 'sessions' && sessionRef.type === 'run' && e.runIds?.includes(sessionRef.id))) {
        last = undefined
        hintsInvalidatedAt = refreshRevision.current + 1
        setSnapshot((s) => s?.data.contextualReply ? { ...s, data: { ...s.data, contextualReply: undefined } } : s)
        return reads.request(refresh)
      }
      if (e.kind === 'outside' && !e.pairedWithSessions && !e.listOnly && sessionRef.type === 'outside') {
        if (!e.outsideIds || e.outsideIds.includes(sessionRef.id)) reads.request(refresh)
      }
      if (e.kind !== 'sessions') return
      // A filed outside ref follows its resolved run. Observed runs also recheck their quiet period.
      if (sessionRef.type === 'outside' && e.runIds && resolvedRun !== undefined &&
          (resolvedRun === null || !e.runIds.includes(resolvedRun))) return
      if (e.runIds && driven && sessionRef.type === 'run' && !e.runIds.includes(sessionRef.id)) return
      reads.request(refresh)
    })
    void refresh()
    void bridge.sessions.watch(sessionRef).catch(() => {})
    return () => {
      active = false
      refreshRevision.current++
      reading?.clear()
      clearTimeout(quietTimer)
      reads.dispose()
      off()
      void bridge.sessions.unwatch(sessionRef).catch(() => {})
    }
    // A new ref object for the same session is the same visit, and opened applies to its first read only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, key])

  // A run's new output counts as seen while its thread is on screen: not while Settings covers it, and again on Back.
  const run = data?.run ?? null
  const unseenRunId = run?.hasOutput && run.outputSeenAt === null ? run.id : null
  const snapshotRevision = snapshot?.revision
  const covered = useCovered()
  useEffect(() => {
    // Main acknowledges the run's current output by ID. Check again here in case a broadcast arrived after rendering.
    if (unseenRunId && !covered && snapshotRevision === refreshRevision.current) {
      void bridge.runs.markSeen(unseenRunId).catch(() => {})
    }
  }, [bridge, unseenRunId, covered, snapshotRevision])

  // Where Chad left off: read as the view opens (it remounts per session), and moved when the thread is back on screen
  // (the window shown and focused again, or Settings closed) with something new since, before that counts as seen.
  const onScreen = useAttended() && !covered
  const displayedId = run?.id ?? data?.ref.id
  const link = data?.sessionLink ?? null
  useLayoutEffect(() => {
    if (onScreen && displayedId) onVisit?.(displayedId, link)
  }, [onScreen, onVisit, displayedId, link])
  const [leftOff, setLeftOff] = useState(() => readLeftOff(key))
  const recorded = data?.thread?.items
  const items = recorded ?? []
  const history = useThreadHistory(recorded, visit, scrollRef)
  const refreshImages = useContext(RefreshImages)
  const firstMounted = items[history.from]?.id
  useLayoutEffect(() => {
    refreshImages()
  }, [firstMounted, refreshImages])
  const last = items.at(-1) ?? null
  const lastSize = last ? itemSize(last) : 0
  // The newest item, at its current size, counts as seen once Chad is at the end of the thread with it on screen.
  const seen = useRef(leftOff)
  const writer = useMemo(() => leftOffWriter(key), [key])
  useEffect(() => {
    if (!onScreen) return
    window.addEventListener('pagehide', writer.flush)
    return () => {
      window.removeEventListener('pagehide', writer.flush)
      writer.flush()
    }
  }, [onScreen, writer])
  const lastSeen = () => tailSeen(seen.current, last)
  const noteSeen = () => {
    if (!onScreen || !atBottom.current || !last || lastSeen()) return
    seen.current = { item: last.id, size: lastSize }
    writer.note(seen.current)
  }
  useEffect(() => {
    if (onScreen && !lastSeen()) setLeftOff(seen.current)
  }, [onScreen]) // eslint-disable-line react-hooks/exhaustive-deps
  const markAt = useMemo(() => markBefore(leftOff, items), [leftOff, items])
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
  const followedAt = useRef<{ top: number; height: number } | null>(null)
  const replyPosition = useRef<{ top: number } | null>(null)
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
    } else if (holdFirst.current === false && atBottom.current) {
      el.toggleAttribute('data-follow-end', true)
      const height = el.scrollHeight
      el.scrollTop = height
      followedAt.current = { top: el.scrollTop, height }
    }
  }, [])
  // Change only this scroller. A thread behind Settings keeps its layout until it is uncovered.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || covered) return
    const sync = () => {
      const style = activeTheme('conversation')?.id ?? 'chat'
      if (style === el.dataset.transcript) return
      const reading = holdFirst.current === false && !atBottom.current
      const position = reading ? readingPosition(el) : undefined
      const top = reading ? el.scrollTop : 0
      el.dataset.transcript = style
      if (reading) restoreReadingPosition(el, position, top)
      else place()
    }
    sync()
    return onThemeChange('conversation', sync)
  }, [covered, place])
  useLayoutEffect(() => {
    const el = scrollRef.current
    return () => {
      if (!el || !visit || visit.scroll === undefined || holdFirst.current !== false) return
      const position = readingPosition(el)
      if (position) visit.readingPosition = position
      else delete visit.readingPosition
    }
  }, [visit])
  useLayoutEffect(() => {
    // The observer follows ordinary size changes. Opening and holding an approval need a placement even without one.
    if (!data || holdFirst.current === false) return
    if (holdFirst.current === null && visit?.scroll !== undefined && scrollRef.current) {
      holdFirst.current = false
      atBottom.current = false
      restoreReadingPosition(scrollRef.current, visit.readingPosition, visit.scroll)
    }
    holdFirst.current ??= pendingRef.current !== null
    place()
  }, [data, place, visit])
  const shellCount = data?.shells.length ?? 0
  const previousShellCount = useRef(0)
  useLayoutEffect(() => {
    const removed = shellCount < previousShellCount.current
    previousShellCount.current = shellCount
    const el = scrollRef.current
    const end = followedAt.current
    if (!removed || !el || !end) return
    // Carried commands can disappear before the provider transcript shows the reply. Remember the shorter end
    // before another commit grows it, when even a scroll event from the clamp can look like a move into history.
    const height = el.scrollHeight
    const top = el.scrollTop
    if (height < end.height && top < end.top && Math.abs(top - Math.max(0, height - el.clientHeight)) <= 1) {
      followedAt.current = { top, height }
    }
  }, [shellCount])
  // Save the offset with the layout it belongs to. Prepending at scrollTop zero resizes the
  // content without a scroll event. An approval placed by the app is not a reader position.
  const savePosition = useCallback(() => {
    const el = scrollRef.current
    if (!visit || !el || holdFirst.current !== false) return
    if (atBottom.current) delete visit.scroll
    else visit.scroll = el.scrollTop
    const from = history.historyRef.current
    if (!atBottom.current && from) visit.threadStart = from
    else delete visit.threadStart
  }, [visit, history.historyRef])
  const handledSearch = useRef<ThreadSearchMessage>()
  const [searchMissing, setSearchMissing] = useState(false)
  const searchReady = data !== null || loadError !== null
  const { from, reveal } = history
  useLayoutEffect(() => {
    waitingForSearch.current = false
    if (!searchMessage || handledSearch.current === searchMessage || covered || !searchReady) return
    const { role, snippet, remaining } = searchMessage
    // Match the raw message, before Markdown rendering or user-text trimming, and prefer the newest message.
    const matches = (text: string) => {
      if (!text.includes(snippet)) return false
      if (!remaining) return true
      const lower = text.toLowerCase()
      return remaining.every(term => lower.includes(term.toLowerCase()))
    }
    const queued = role === 'user' && data?.queued.findLast(q => matches(shellsOf(q.id, q.text).text))
    const index = queued ? -1 : items.findLastIndex(item => item.kind === role && matches(item.text))
    // A busy thread can keep refreshing. Jump as soon as a snapshot has the
    // message, but wait for a pending read before declaring it unavailable.
    if (!queued && index < 0) {
      if (readingThread.current) {
        waitingForSearch.current = true
        return
      }
      if (!loadError && !items.length && data?.working) return
    }
    if (index >= 0 && index < from) return reveal(index)

    const scroller = scrollRef.current
    const item = items[index]
    const target = queued
      ? scroller?.querySelector<HTMLElement>(`[data-queued-message="${CSS.escape(queued.id)}"]`)
      : item && scroller?.querySelector<HTMLElement>(`[data-thread-message="${CSS.escape(item.id)}"]`)
    handledSearch.current = searchMessage
    scroller?.querySelector('[data-search-match]')?.removeAttribute('data-search-match')
    setSearchMissing(!target)
    if (target && scroller) {
      // Release approval placement and tail following before scrolling into older history.
      holdFirst.current = false
      atBottom.current = false
      followedAt.current = null
      replyPosition.current = null
      scroller.removeAttribute('data-follow-end')
      target.setAttribute('data-search-match', '')
      target.scrollIntoView({ block: 'start', container: 'nearest' } as ScrollIntoViewOptions)
      scroller.focus({ preventScroll: true })
      savePosition()
    }
    onSearchMessageHandled?.(searchMessage)
  }, [searchMessage, onSearchMessageHandled, covered, searchReady, searchRead, data, loadError, items, from, reveal, savePosition])
  // A size change with no read (an image arriving, the window resized) keeps the same place.
  const contentRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      place()
      savePosition()
      history.fillViewport()
    })
    for (const el of [scrollRef.current, contentRef.current]) if (el) observer.observe(el)
    return () => observer.disconnect()
  }, [place, savePosition, history.fillViewport])
  // What Chad sends shows at the end: the view follows it there, leaving the approvals it opened on.
  const followEnd = useCallback(() => {
    holdFirst.current = false
    atBottom.current = true
    place()
    savePosition()
  }, [place, savePosition])
  useEffect(noteSeen, [last?.id, lastSize, onScreen]) // eslint-disable-line react-hooks/exhaustive-deps

  const trackScroll = (el: HTMLDivElement) => {
    const top = el.scrollTop
    const end = followedAt.current
    // Scroll events may report an earlier placement after output has grown. A taller viewport can also have
    // clamped that placement against the old content before the new output arrived.
    const clamped = end ? Math.min(end.top, Math.max(0, end.height - el.clientHeight)) : top
    if (!end || (top !== end.top && Math.abs(top - clamped) > 1)) {
      atBottom.current = nearEnd(el)
      const placedApproval = holdFirst.current && Math.abs(top - (heldAt.current ?? top)) <= 1
      if (!placedApproval) {
        if (holdFirst.current) holdFirst.current = false
        if (replyPosition.current && Math.abs(top - replyPosition.current.top) > 1) replyPosition.current = null
      }
      const following = atBottom.current && holdFirst.current === false
      followedAt.current = following ? { top, height: el.scrollHeight } : null
      el.toggleAttribute('data-follow-end', following || replyPosition.current !== null)
    }
  }

  const onScroll = () => {
    if (!scrollRef.current) return
    trackScroll(scrollRef.current)
    savePosition()
    noteSeen()
  }

  // An explicit request can be followed by Back before resize or scroll is delivered.
  const expandHistory = useCallback((expand: () => void) => {
    flushSync(expand)
    savePosition()
  }, [savePosition])
  const hasEarlierHistory = history.from > 0
  useEffect(() => {
    if (!hasEarlierHistory || covered) return
    // Chromium dispatches Select All on the body before computing the range, including
    // from Electron's native menu. A drag starts on the text and an editor targets itself.
    const onSelectStart = (event: Event) => {
      if (event.defaultPrevented || event.target !== document.body) return
      const active = document.activeElement
      if (!active || !scrollRef.current?.contains(active) || isTextField(active) || active.closest('.xterm')) return
      if (!document.querySelector('[role="dialog"]')) expandHistory(history.showAll)
    }
    document.addEventListener('selectstart', onSelectStart)
    return () => document.removeEventListener('selectstart', onSelectStart)
  }, [hasEarlierHistory, covered, history.showAll, expandHistory])

  // What turn-by-turn voice speaks; read once per thread read, not on every render.
  // Keyed on what it reads, so a shell command's streaming output does not redo it.
  const answer = useMemo(() => (data ? finalAnswer(data) : null), [data?.thread, data?.working]) // eslint-disable-line react-hooks/exhaustive-deps
  // The live step without what the thread just above it already says; redone only when either changes.
  const liveStep = useMemo(() => data?.step && unshownStep(data.step, data.thread?.items ?? []), [data?.step, data?.thread]) // eslint-disable-line react-hooks/exhaustive-deps

  // New Child Session: the composer switches to starting one under the card's top session, on that session's defaults.
  const [child, setChild] = useState<{ defaults: ChildDefaults; title: string | null } | null>(null)
  const newSession = useAction()
  // The session's terminal panel, open across leaving the session and coming back; offered once its folder is known.
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const shared = data?.claudeTerminal === 'shared'
  const liveCodex = data?.codexTerminal === 'external' || data?.codexTerminal === 'waiting'
  const attach = shared || liveCodex
  const panelKey = attach ? `attach:${key}` : key
  const terminalOpen = openTerminals.has(panelKey)
  const setTerminalOpen = (open: boolean) => {
    if (open) openTerminals.add(panelKey)
    else openTerminals.delete(panelKey)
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
  const openChild = (top: SessionRef) => void newSession.run(async () => setChild({ defaults: await bridge.sessions.childDefaults(top), title: parentTitle }))
  // The card's pin and done check share one action, so its error is always the latest of the two.
  const cardAction = useAction()
  const setCardDone = card?.onSetDone
  const barError = newSession.error ?? cardAction.error
  // Add to a shift, never from an item's own session: the reply box's only from a run Orbit drives (an item links back
  // to its thread by that run), a new child session's linked to it when there is one.
  const shiftTarget = shift && shift.link?.role !== 'worker' ? { shifts: bridge.shifts, onOpenShifts: shift.onOpenShifts } : null

  const shellRunning = data?.shells.some((r) => r.running) ?? false
  // A run Orbit drives with a loop scheduled: Stop ends it, between its turns too.
  // Or one whose last Stop could not stop everything (a goal still active): Stop stays offered, to try again.
  const stopBetweenTurns = !!data?.run && !isObserved(data.run) && stopOwed(data.run, Date.now())
  // Stable, so the memoized command blocks keep their render while output streams.
  const stopShell = useCallback((runId?: string) => void bridge.sessions.stopShell(sessionRef, runId).catch(() => {}), [bridge, key]) // eslint-disable-line react-hooks/exhaustive-deps
  // `!cmd` from the composer and Run on an agent's shell block: the command runs in the session's folder and shows at
  // the thread's end at once; it starts no turn.
  const runShell = useCallback(
    async (command: string, watched?: boolean) => {
      if (watched) await bridge.sessions.shell(sessionRef, command, true)
      else await bridge.sessions.shell(sessionRef, command)
      followEnd()
    },
    [bridge, key, followEnd], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const agent = runAgent(data?.run, bridge.runs, useModels().shown)

  const finished = data?.answerComplete ?? (!!run && !isObserved(run) && (run.status === 'idle' || run.status === 'completed'))
  const open = data?.pending.filter((p) => p.state === 'open') ?? []
  // The dock's composer: starting a session under the card while New Child Session is open, else replying to this one.
  const reply = async (text: string, images: Attachment[], command?: string) => {
    const start = { top: scrollRef.current?.scrollTop ?? 0 }
    replyPosition.current = start
    // An image loading above the reader must not turn browser anchoring into a scroll that cancels this send.
    scrollRef.current?.toggleAttribute('data-follow-end', true)
    try {
      const next = liveCodex
        ? await bridge.sessions.reply(sessionRef, text, images, command, true)
        : await (command === undefined ? bridge.sessions.reply(sessionRef, text, images) : bridge.sessions.reply(sessionRef, text, images, command))
      // The reply can already be rendered or arrive on a later read. Place at acceptance, unless the reader moved.
      if (replyPosition.current === start && scrollRef.current) {
        trackScroll(scrollRef.current)
        if (replyPosition.current === start) followEnd()
      }
      if (sessionKey(next) !== key) moveTo(next)
    } finally {
      if (replyPosition.current === start) {
        replyPosition.current = null
        scrollRef.current?.toggleAttribute('data-follow-end', followedAt.current !== null)
      }
    }
  }
  const hint = data?.contextualReply
  const hintText = hint?.id === answer?.id && answer ? contextualReplyText(hint?.text) : null
  const contextualReply = data && answer && hintText && sessionKey(data.ref) === key &&
    finished && data.reply.mode === 'continue' && !data.reply.unconfirmedLiveReply && !data.thread?.ask &&
    !data.delivery && !data.approvals.length && !open.length && !data.queued.length && !data.held.length && !shared
    ? { id: answer.id, text: hintText }
    : null
  const composerProps: SessionComposerProps | null = !data
    ? null
    : child
      ? {
          mode: {
            kind: 'start',
            child: {
              defaults: child.defaults,
              // A parent that aged off the board still supplies this draft's fork context.
              originalParent: parent && sessionKey(parent) === sessionKey(child.defaults.parent) ? null : child.title,
              onCancel: () => setChild(null),
            },
            onStart: async (input, voice) => {
              const open = await opensStarted(bridge.settings, voice)
              const run = await bridge.sessions.start(input)
              // Run in background: back to replying here; the new session joins the card's panel once the board lists it.
              if (!open) return setChild(null)
              const ref: SessionRef = { type: 'run', id: run.id }
              if (onStarted) onStarted(ref, outsideLine(input.text) || attachmentsTitle(input.images), voice, child.defaults.parent.id)
              else onShow(ref)
            },
            folders: bridge.sessions.folders,
            chooseFolder: bridge.sessions.chooseFolder,
            checkFolder: bridge.sessions.checkFolder,
            settings: bridge.settings,
            ...(shiftTarget ? { shift: { ...shiftTarget, sourceRunId: data.run?.id } } : {}),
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
            // Model, effort and speed changes apply from the next turn. Delegation stays with Orbit-started runs.
            ...(agent ? { agent } : {}),
            ...(agent && data.run?.origin === 'orbit' && (shift?.link?.role === 'worker' || !parent || sessionKey(parent) === key) ? { delegationRunId: data.run.id } : {}),
            session: sessionRef,
            answer,
            contextualReply,
            // Replies still queued or held count too: the one just sent is the first Up recalls.
            prompts: () =>
              threadPrompts(data.thread?.items ?? [], [...data.queued.map((q) => shellsOf(q.id, q.text).text), ...data.held.map((h) => h.text)]),
            cost: { own: data.cost, sides: sideCosts },
            // The run's own list (absolute, as main saved it). Only a run Orbit drives carries extra folders: an outside
            // session gets them once Orbit runs it.
            extraFolders: data.run?.extraFolders ?? [],
            // A shift's session too: it is an ordinary session in its worktree, and folders saved there reach its next turn.
            ...(data.run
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
            ...(shiftTarget && data.run ? { shift: { ...shiftTarget, folder: data.run.folder, sourceRunId: data.run.id } } : {}),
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
        }

  // The question the session's last turn ended on, while the composer replies to it (not while it starts a child).
  const nextStep = child || shared ? undefined : data?.thread?.ask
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
    (command: string, watched?: boolean) => {
      const mine = ++lastRun.current
      setRunError(null)
      // Only the latest Run's failure shows, as with links.
      runShell(command, watched).catch((err: unknown) => mine === lastRun.current && setRunError(errorMessage(err)))
    },
    [runShell],
  )
  // Another session's thread does not show this one's failed command.
  useEffect(() => setRunError(null), [key])

  const [reviewSlot, setReviewSlot] = useState<HTMLDivElement | null>(null)
  const managed = bridge.portable?.managed
  const showPrompt = !!composerProps && (!shared || !terminalReady || child || draft?.text || !!draft?.files.length)
  const view = (
    // The viewer steps through every mounted image on the page: the thread's, and those in the cards waiting on Chad.
    <div className={styles.view} data-image-scope="" data-wide={wide || undefined} data-no-prompt={!showPrompt || undefined}>
      <div className={styles.bar}>
        <div className={styles.measure}>
          <div className={styles.topRow}>
            <div ref={setReviewSlot} className={styles.reviewSlot} />
            {data && <SessionCopyActions key={key} data={data} />}
            {parent && (
              <HoverTooltip content="New child session" focusable={false}>
                <Button
                  hierarchy="ghost"
                  size="xs"
                  iconOnly
                  startIcon={<Plus />}
                  aria-label="New child session"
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
                data-view-toggle=""
                aria-pressed={terminalOpen}
                className={terminalReady ? undefined : styles.hiddenInPlace}
                tabIndex={terminalReady ? undefined : -1}
                aria-hidden={terminalReady ? undefined : true}
                onClick={() => setTerminalOpen(!terminalOpen)}
              />
            </HoverTooltip>
            <ConversationPicker settings={bridge.settings} />
            <HoverTooltip content={wide ? 'Standard width' : 'Wide'} focusable={false}>
              <Button
                hierarchy="ghost"
                size="xs"
                iconOnly
                startIcon={<MoveHorizontal />}
                aria-label="Wide"
                data-view-toggle=""
                aria-pressed={wide}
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
                />
                {setCardDone && (
                  <DoneCheck
                    done={card.done}
                    disabled={cardAction.busy}
                    onToggle={() => void cardAction.run(() => setCardDone(!card.done))}
                    tooltip={card.done ? 'Reopen' : 'Mark done'}
                  />
                )}
              </>
            )}
          </div>
          {data && <Previews bridge={bridge} session={sessionRef} />}
          <StatusLines id={data?.run ? sessionKey({ type: 'run', id: data.run.id }) : key} />
          {shift?.link && <ShiftStrip link={shift.link} onView={shift.onView} />}
          {searchMissing && (
            <Text variant="body-sm" tone="secondary" role="status">The matching message is unavailable in this transcript.</Text>
          )}
          {barError && (
            <Text variant="body-sm" tone="system-destructive" role="alert">
              {barError}
            </Text>
          )}
        </div>
      </div>
      <div ref={scrollRef} className={styles.scroll} data-partial-history={history.from > 0 || undefined} onScroll={onScroll}
        tabIndex={history.from > 0 ? 0 : -1} role="region" aria-label="Session transcript">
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
          {history.from > 0 && (
            <div ref={history.controlsRef} className={styles.history}>
              <Text as="span" variant="body-sm" tone="tertiary" role="status">
                {`${history.from.toLocaleString()} earlier messages`}
              </Text>
              <Button hierarchy="secondary" size="xs" onClick={() => {
                if (history.from <= PAGE_SIZE) scrollRef.current?.focus({ preventScroll: true })
                expandHistory(history.loadEarlier)
              }}>Load earlier messages</Button>
              <Button hierarchy="ghost" size="xs" onClick={() => {
                scrollRef.current?.focus({ preventScroll: true })
                expandHistory(history.showAll)
              }}>Show all messages</Button>
            </div>
          )}
          {data && (data.thread || data.shells.length > 0 || failure || data.step) && (
            <ol className={styles.items} data-transcript-list="" aria-label="Thread">
              {data.thread && (
                <RecordedItems
                  items={data.thread.items}
                  from={history.from}
                  markAt={markAt}
                  provider={data.provider}
                  folder={pathsFolder}
                  onOpenLink={openLink}
                  onRunCommand={data.shell ? runCommand : undefined}
                />
              )}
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
                  <RunBlock run={r} onStop={stopShell}
                    onDismiss={() => void bridge.sessions.dismissCheck(sessionRef, r.id).catch((e: unknown) => setRunError(errorMessage(e)))}
                    onDraft={draft && !child ? (excerpt) => {
                      if (draft.sending || /^[!\/]/.test(draft.text.trimStart())) {
                        setRunError('Finish the current command before adding a failure.')
                        return
                      }
                      setRunError(null)
                      updateDraft(draft, { text: [draft.text, excerpt].filter(Boolean).join('\n\n') })
                      followEnd()
                    } : undefined}
                  />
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
                queuedId={q.id}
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
              {held.failedId !== undefined && i === 0 && (
                <Button hierarchy="ghost" size="xs" onClick={() => void bridge.sessions.dismissHeld(sessionRef, held.failedId!).catch(() => {})}>
                  Dismiss
                </Button>
              )}
              {held.error && !shared && i === 0 && (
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
                inTerminal={!!data.claudeTerminal || liveCodex}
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
            <section ref={pendingRef} data-approval-list="" aria-label="Approvals" className={styles.pending}>
              {open.map((p) => (
                <PendingCard key={p.id} pending={p} folder={pathsFolder} onAnswer={(answer) => bridge.pending.answer(p.id, answer)} />
              ))}
            </section>
          )}
        </div>
      </div>
      {composerProps && (
        <div className={composerStyles.dock}>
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
            {data?.tasks && !child && <TaskList key={`${key}:tasks`} tasks={data.tasks} onOpenJob={onOpenJob} />}
            {data?.codexTerminal === 'waiting' && terminalReady && !child && !terminalOpen && !data.approvals.length && (
              <Button hierarchy="secondary" size="sm" startIcon={<SquareTerminal />} onClick={() => setTerminalOpen(true)}>
                Answer in Codex
              </Button>
            )}
            {shared && terminalReady && !child && !terminalOpen && (
              <HStack gap="gap-sm" align="center" wrap>
                <Button hierarchy="secondary" size="sm" startIcon={<SquareTerminal />} onClick={() => setTerminalOpen(true)}>
                  Reply in Claude
                </Button>
                <Text variant="body-sm" tone="tertiary">Both windows share one prompt. Finish typing in one before switching.</Text>
              </HStack>
            )}
            {!child && sideReviews.length > 0 && (
              <section aria-label="Side session requests" className={styles.sideReviews}>
                {sideReviews.map(({ id, title }) => (
                  <Fragment key={id}>
                    {managed && (
                      <ManagedScheduleCard runId={id} api={managed}
                        side={{ title, reportError: setRunError, restoreFocus: () => scrollRef.current?.focus({ preventScroll: true }) }}
                        onChange={bridge.onChange} openRun={(id) => onShow({ type: 'run', id })} />
                    )}
                    <StartProposalCards runId={id} side={title} runs={bridge.runs} onChange={bridge.onChange} />
                  </Fragment>
                ))}
              </section>
            )}
            {!child && data?.run?.origin === 'orbit' && managed && (
              <ManagedScheduleCard key={data.run.id} runId={data.run.id} api={managed} reviewSlot={reviewSlot}
                onChange={bridge.onChange} openRun={(id) => onShow({ type: 'run', id })} />
            )}
            {!child && data?.run && isOrbitDriven(data.run) && (
              <StartProposalCards key={`${data.run.id}:starts`} runId={data.run.id} runs={bridge.runs} onChange={bridge.onChange} />
            )}
            {showPrompt && (
              <SessionComposer key={child ? `${key}:new` : key} {...composerProps} voice={bridge} />
            )}
          </div>
        </div>
      )}
      {terminalOpen && terminalReady && data && (
        <TerminalPanel
          key={panelKey}
          attach={attach}
          bridge={bridge}
          sessionRef={sessionRef}
          terminalKey={terminalKey(data.run?.id ?? null, sessionRef)}
          agent={(attach || data.run?.nativeRef) && isCliProvider(data.provider) ? AGENT_TERMINAL_TITLE[data.provider] : null}
          onHide={() => setTerminalOpen(false)}
        />
      )}
    </div>
  )
  return <ShowAllImageHistory.Provider value={history.from > 0 ? history.showAll : undefined}>{view}</ShowAllImageHistory.Provider>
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
  const host = modelRoute(data.run?.model, data.provider) ?? data.provider
  const sync = syncLine(data, orbitOnly)
  const trackerSession = bridge.tracker && data.sessionLink ? parseOrbitUrl(data.sessionLink) : null
  const folders = data.folder ? folderSummary(data.folder, data.extraFolders) : null
  return (
    <header className={styles.header}>
      <div className={styles.titleRow}>
        <span className={styles.host}>
          {data.worktree && <WorktreeBadge worktree={data.worktree} size={16} />}
          <span className={styles.provider} style={{ color: HOST_COLOR[host] }}><HostBadge provider={host} size={18} /></span>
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
          <Text variant="body-title-lg" tone="inherit" as="h1" className={styles.title}>
            {data.renamable ? (
              <button type="button" className={styles.rename} disabled={busy} onClick={edit.begin}>
                {data.title}
              </button>
            ) : (
              data.title
            )}
          </Text>
        )}
        {bridge.tracker && trackerSession && isCliProvider(trackerSession.provider) && (
          <TrackerSessionSettings bridge={bridge.tracker} provider={trackerSession.provider} nativeRef={trackerSession.ref} />
        )}
        {data.opensIn && (
          <HoverTooltip content={`Open in ${PROVIDER_LABEL[data.opensIn]}`} focusable={false}>
            <Button
              hierarchy="ghost"
              size="xs"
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
        {data.statusKind ? <StatusLabel status={data.statusKind} label={data.status.text} /> : (
          <Text variant="body-sm" tone={data.status.tone} as="span">{data.status.text}</Text>
        )}
        {folders && data.folder && (
          <span title={folders.title}>
            {' · '}
            <SearchButton scope={{ folder: data.folder }}>{folders.label}</SearchButton>
          </span>
        )}
        {data.git && (
          <>
            {' · '}
            <GitChip git={data.git} density="header" />
          </>
        )}
      </Text>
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

/** The refresh loop serializes reads, but React may not have committed the previous one yet. Advance the
 * revision together with its rows here, independently of rendering and the separate live shell updates. */
function threadReader(sessions: OrbitBridge['sessions'], ref: SessionRef) {
  let base: number | null = null
  let previous: ThreadItem[] | undefined
  return async (options?: { opened?: boolean }): Promise<SessionThread> => {
    const update = await sessions.threadUpdate?.(ref, base, options)
    if (update && 'base' in update && update.base === base && previous) {
      previous = applyThreadChanges(previous, update.changes)
      base = update.revision
      return { ...update.data, thread: { ...update.thread, items: previous } }
    }
    // A reset or a full-only bridge still reuses unchanged objects. Never repeat a guarded folder check.
    const full = update && !('base' in update) ? update : null
    const data = full ? full.data : await sessions.thread(ref, update ? undefined : options)
    base = full?.revision ?? null
    if (!previous || !data.thread) {
      previous = data.thread?.items
      return data
    }
    previous = applyThreadChanges(previous, threadChanges(previous, data.thread.items))
    return { ...data, thread: { ...data.thread, items: previous } }
  }
}

type ShellChange = Extract<ChangeEvent, { kind: 'shells' }>

function applyShells(rows: ShellRun[], event: ShellChange) {
  if (!event.outputOnly) return keepShells(rows, event.shells)
  const updates = new Map(event.shells.map((r) => [r.id, r]))
  return rows.map((r) => updates.get(r.id) ?? r)
}

/** Commands as main sent them, each one that did not change kept as the object already shown, so its RunBlock skips. */
function keepShells(prev: ShellRun[], next: ShellRun[]): ShellRun[] {
  const shown = new Map(prev.map((r) => [r.id, r]))
  return next.map((r) => {
    const old = shown.get(r.id)
    return old && (Object.keys(r) as (keyof ShellRun)[]).every((k) => old[k] === r[k]) ? old : r
  })
}

interface ItemProps {
  item: ThreadItem
  provider: Provider
  /** Where the session works now, where a relative file link in a message is (`src/a.ts`). */
  folder: string | null
  onOpenLink(href: string, folder: string | null): void
  onRunCommand?: ((command: string, watched?: boolean) => void) | undefined
}

const RecordedItems = memo(function RecordedItems({
  items, markAt, from, provider, folder, onOpenLink, onRunCommand
}: Omit<ItemProps, 'item'> & {
  items: ThreadItem[]
  markAt: string | null
  from: number
}) {
  // Bound both React reconciliation and Chromium flex layout on a streaming edit. Match against
  // committed pages only: React can interrupt a render.
  const committed = useRef<HistoryPage[]>([])
  const pages = useMemo(() => historyPages(items, committed.current), [items])
  useLayoutEffect(() => { committed.current = pages }, [pages])
  let end = 0
  return pages.map(({ key, rows }) => {
    const offset = Math.max(0, from - end)
    end += rows.length
    if (offset >= rows.length) return null
    return <MessagePage key={key} rows={rows} offset={offset} grouped={key !== 0}
      markAt={markAt} provider={provider} folder={folder} onOpenLink={onOpenLink} onRunCommand={onRunCommand} />
  })
})

const MessagePage = memo(function MessagePage({
  rows, offset, grouped, markAt, ...props
}: Omit<ItemProps, 'item'> & { rows: ThreadItem[]; offset: number; grouped: boolean; markAt: string | null }) {
  const children = (offset ? rows.slice(offset) : rows).map((item) => (
    <Fragment key={item.id}>
      {item.id === markAt && <LeftOffMark />}
      <Item item={item} {...props} />
    </Fragment>
  ))
  // Keep short threads flat. Present longer ones as a single list too: give the messages explicit
  // listitem roles so they do not inherit the presentational role of the inner ol.
  if (!grouped) return children
  return (
    <li role="presentation" data-thread-page="">
      <ol role="presentation" className={styles.items}>{children}</ol>
    </li>
  )
})

/** Local wall time from the provider record. Never infer a missing timestamp from a neighboring message. */
function clock(at: string | null): string | undefined {
  if (!at) return undefined
  const date = new Date(at)
  return Number.isFinite(date.getTime()) ? date.toTimeString().slice(0, 8) : undefined
}

/** One thread entry. Memoized: reconcile keeps an unchanged item's object across re-reads, so it does not re-render. */
export const Item = memo(function Item({ item, provider, folder, onOpenLink, onRunCommand }: ItemProps) {
  if (item.kind === 'tools') return <Tools item={item} provider={provider} folder={folder} />
  // Orbit's own line (a speed notice), quieter than the agent's words, where it happened.
  if (item.kind === 'notice') {
    return (
      <li role="listitem" data-thread-message={item.id}>
        <Text variant="body-sm" tone="tertiary" role="note">
          {item.text}
        </Text>
      </li>
    )
  }
  if (item.kind === 'shell') {
    return (
      <li role="listitem" className={styles.command} data-thread-message={item.id} data-clock={clock(item.at)}>
        <ShellBlock command={item.command} stdout={item.stdout} stderr={item.stderr} />
      </li>
    )
  }
  if (item.kind === 'user') {
    // Chad's own words show as he typed them, as both apps show them, with the files he attached above them: the
    // images, then the other files by name.
    return (
      <li role="listitem" className={styles.user} data-thread-message={item.id} data-clock={clock(item.at)}>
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
    <li role="listitem" className={styles.assistant} data-thread-message={item.id} data-clock={clock(item.at)}>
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
  queuedId,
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
  queuedId?: string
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
    <section aria-label={label} data-queued-message={queuedId} className={styles.replySection}>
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
    <li role="listitem" className={styles.leftOff} aria-label="Where you left off">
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
    <li role="listitem" className={styles.tools} data-thread-message={item.id}>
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
