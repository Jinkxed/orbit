import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import type { SessionThread } from '../../shared/thread'
import type { Visit } from '../state/history'
import { activeTheme, onThemeChange } from '../theme/core'
import { readingPosition, restoreReadingPosition } from './readingPosition'
import type { useThreadHistory } from './useThreadHistory'

/** Within this many pixels of the end counts as at the bottom: new messages keep the view pinned there. */
const BOTTOM_SLACK = 48
export const nearEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK

/** Keep the transcript at its saved position, first approval, or live end as its content changes. */
export function useThreadScroll(
  scrollRef: RefObject<HTMLDivElement>,
  { historyRef, fillViewport }: Pick<ReturnType<typeof useThreadHistory>, 'historyRef' | 'fillViewport'>,
  data: SessionThread | null,
  visit: Visit | undefined,
  covered: boolean,
  wide: boolean,
) {
  const atBottom = useRef(true)
  // Hold the first approval in place through layout changes until the reader scrolls, replies, or answers it.
  // A late-loading image can otherwise push an approval below the viewport.
  const pendingRef = useRef<HTMLElement>(null)
  // Null until the first read places the view.
  const holdFirst = useRef<boolean | null>(null)
  // A scroll away from this placement releases the hold, including scrolling with Find or VoiceOver.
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
  }, [scrollRef])
  const contentRef = useRef<HTMLDivElement>(null)
  // Measure the real margin, including space balancing an open side panel. Capture the visible
  // row before moving clocks: adding a line to each turn can shift a long thread by many screens.
  const syncLayout = useCallback(() => {
    const el = scrollRef.current
    const content = contentRef.current
    if (!el || !content || covered) return
    const style = activeTheme('conversation')?.id ?? 'chat'
    const timestamps = activeTheme('timestamps')?.id ?? 'on'
    // The measure also has 24px of inner padding. Leave room for HH:MM:SS and a 12px gap.
    const margin = timestamps === 'on' && content.offsetLeft >= 64
    if (style === el.dataset.transcript && timestamps === el.dataset.timestamps && margin === el.hasAttribute('data-time-margin')) return
    const reading = holdFirst.current === false && !atBottom.current
    const position = reading ? readingPosition(el) : undefined
    const top = reading ? el.scrollTop : 0
    if (el.dataset.transcript !== style) el.dataset.transcript = style
    if (el.dataset.timestamps !== timestamps) el.dataset.timestamps = timestamps
    el.toggleAttribute('data-time-margin', margin)
    if (reading) restoreReadingPosition(el, position, top)
    else place()
  }, [covered, place, scrollRef])
  // Standard and Wide can have the same outer width but different margins.
  useLayoutEffect(syncLayout, [syncLayout, wide])
  useLayoutEffect(() => {
    if (covered) return
    const stopStyle = onThemeChange('conversation', syncLayout)
    const stopTimes = onThemeChange('timestamps', syncLayout)
    return () => { stopStyle(); stopTimes() }
  }, [covered, syncLayout])
  useLayoutEffect(() => {
    const el = scrollRef.current
    return () => {
      if (!el || !visit || visit.scroll === undefined || holdFirst.current !== false) return
      const position = readingPosition(el)
      if (position) visit.readingPosition = position
      else delete visit.readingPosition
    }
  }, [visit, scrollRef])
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
  }, [data, place, visit, scrollRef])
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
  }, [shellCount, scrollRef])
  // Save the offset with the layout it belongs to. Prepending at scrollTop zero resizes the
  // content without a scroll event. An approval placed by the app is not a reader position.
  const savePosition = useCallback(() => {
    const el = scrollRef.current
    if (!visit || !el || holdFirst.current !== false) return
    if (atBottom.current) delete visit.scroll
    else visit.scroll = el.scrollTop
    const from = historyRef.current
    if (!atBottom.current && from) visit.threadStart = from
    else delete visit.threadStart
  }, [visit, scrollRef, historyRef])
  const placeSearchMatch = useCallback((target: HTMLElement, scroller: HTMLDivElement) => {
    // Release approval placement and tail following before scrolling into older history.
    holdFirst.current = false
    atBottom.current = false
    followedAt.current = null
    replyPosition.current = null
    scroller.removeAttribute('data-follow-end')
    target.scrollIntoView({ block: 'start', container: 'nearest' } as ScrollIntoViewOptions)
    // Scroll with the previous mark cleared so picking the same message restarts the flash.
    target.setAttribute('data-search-match', '')
    scroller.focus({ preventScroll: true })
    savePosition()
  }, [savePosition])

  // A size change with no read (an image arriving, the window resized) keeps the same place.
  useEffect(() => {
    const observer = new ResizeObserver(entries => {
      // Streaming changes the content height only. Check the gutter only on a pane resize.
      if (entries.some(entry => entry.target === scrollRef.current)) syncLayout()
      place()
      savePosition()
      fillViewport()
    })
    if (scrollRef.current) observer.observe(scrollRef.current, { box: 'border-box' })
    if (contentRef.current) observer.observe(contentRef.current)
    return () => observer.disconnect()
  }, [place, savePosition, scrollRef, fillViewport, syncLayout])
  // Follow a newly sent reply to the end and release any approval hold.
  const followEnd = useCallback(() => {
    holdFirst.current = false
    atBottom.current = true
    place()
    savePosition()
  }, [place, savePosition])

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

  const noteScroll = (el: HTMLDivElement) => {
    trackScroll(el)
    savePosition()
  }

  const startReply = () => {
    const start = { top: scrollRef.current?.scrollTop ?? 0 }
    replyPosition.current = start
    // An image loading above the reader must not turn browser anchoring into a scroll that cancels this send.
    scrollRef.current?.toggleAttribute('data-follow-end', true)
    return {
      accepted() {
        // The reply can already be rendered or arrive on a later read. Place at acceptance, unless the reader moved.
        if (replyPosition.current === start && scrollRef.current) {
          trackScroll(scrollRef.current)
          if (replyPosition.current === start) followEnd()
        }
      },
      finish() {
        if (replyPosition.current === start) {
          replyPosition.current = null
          scrollRef.current?.toggleAttribute('data-follow-end', followedAt.current !== null)
        }
      },
    }
  }

  // An explicit request can be followed by Back before resize or scroll is delivered.
  const expandHistory = useCallback((expand: () => void) => {
    flushSync(expand)
    savePosition()
  }, [savePosition])

  return { atBottom, contentRef, pendingRef, followEnd, noteScroll, expandHistory, placeSearchMatch, startReply }
}
