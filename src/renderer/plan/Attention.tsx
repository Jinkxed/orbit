import { Button, Text, VisuallyHidden } from '@orbit/design-system'
import { Pin } from 'lucide-react'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import type { BoardActions, BoardProps } from '../board/Board'
import type { SessionFamily } from '../../shared/outside'
import { SessionCard, type SessionCardProps, sameSingleCardTime } from '../board/SessionCard'
import { ColumnIcon } from '../board/status'
import { useCardActions, useOrderedCards } from '../board/useSessionCards'
import { useDot } from '../state/useDot'
import { rovingFocus } from '../tabs/rovingFocus'
import { attentionByFamily, type AttentionTab, type SideCardOrder } from './AttentionRows'
import styles from './Attention.module.css'

export type AttentionProps = Required<Pick<BoardProps, 'families' | 'layout' | 'onViewSession' | 'onSetRowDone' | 'onOpenOutside' | 'now'>> &
  { board: Pick<BoardActions, 'pin'>; sideOrder?: MutableRefObject<SideCardOrder> } &
  Pick<BoardProps, 'order' | 'onRenameRow' | 'onApprove' | 'onViewShift' | 'sessionExtensions'>

// Standalone session cards have no drag handlers or nested rows to update.
const SingleCard = memo(function SingleCard(props: SessionCardProps) {
  return <SessionCard {...props} />
}, (before, after) => {
  const keys = Object.keys(before) as (keyof SessionCardProps)[]
  return keys.length === Object.keys(after).length &&
    keys.every(key => key === 'now' || before[key] === after[key]) &&
    sameSingleCardTime(before.row, before.now, after.now)
})

// Recent includes individually completed sessions and can run to thousands of rows.
const RECENT_PAGE = 100

const TABS = [
  { id: 'needs_you', label: 'Needs You', empty: 'No sessions need you right now.' },
  { id: 'working', label: 'Working', empty: 'No sessions are working right now.' },
  { id: 'recent', label: 'Recent', empty: 'No recent sessions.' },
  { id: 'pinned', label: 'Pinned', empty: 'No pinned sessions.' },
] as const

export function Attention({ families, layout, order, sideOrder, now, board, onViewSession, onSetRowDone,
  onOpenOutside, onRenameRow, onApprove, onViewShift, sessionExtensions }: AttentionProps) {
  const [selected, setSelected] = useState<AttentionTab>('needs_you')
  const [recentLimit, setRecentLimit] = useState(RECENT_PAGE)
  const id = useId()
  const section = useRef<HTMLElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const handlers = useCardActions({
    onView: onViewSession, onSetDone: onSetRowDone, onOpen: onOpenOutside, onPin: board.pin,
    onRename: onRenameRow, onApprove, onViewShift,
  })
  const dot = useDot().status
  const cards = useOrderedCards(families, layout, order)
  // Keep the board's order but expose each waiting child and directly pinned session in its own tab.
  const local = useRef<SideCardOrder>(new Map())
  const previous = sideOrder ?? local
  const classify = useMemo(() => attentionByFamily(layout, previous), [layout, previous])
  const { sections, sides } = useMemo(() => {
    const sides: SideCardOrder = new Map()
    const section = (family: SessionFamily) => {
      const rows = classify(family)
      if (family.children.length) sides.set(family.row.cardKey, rows)
      return rows
    }
    const sections = cards.flatMap(card => card.kind === 'session' ? section(card.family) : card.members.map(section))
    return { sections, sides }
  }, [cards, classify])
  useLayoutEffect(() => { previous.current = sides }, [previous, sides])
  const counts = useMemo(() => {
    const counts = { needs_you: 0, working: 0, recent: 0, pinned: 0 }
    for (const section of sections) {
      for (const { id } of TABS) counts[id] += section[id].length
    }
    return counts
  }, [sections])
  const shown = useMemo(() => sections.flatMap(section => section[selected]), [sections, selected])
  const page = selected === 'recent' ? shown.slice(0, recentLimit) : shown
  const tab = TABS.find(tab => tab.id === selected)!

  return (
    <section ref={section} className={styles.attention} aria-labelledby={`${id}-heading`}>
      <VisuallyHidden role="heading" aria-level={2} id={`${id}-heading`}>Session attention</VisuallyHidden>
      <div ref={tabs} className={styles.tabs} role="tablist" aria-label="Session attention" onKeyDown={rovingFocus}>
        {TABS.map(({ id: key, label }) => (
          <button
            key={key}
            type="button"
            className={styles.tab}
            role="tab"
            id={`${id}-${key}`}
            aria-label={label}
            aria-describedby={`${id}-${key}-count`}
            aria-controls={`${id}-list`}
            aria-selected={selected === key}
            tabIndex={selected === key ? 0 : -1}
            onClick={() => {
              // A pinned tab strip can be many rows below the first result of the new filter.
              if (section.current && tabs.current && tabs.current.getBoundingClientRect().top > section.current.getBoundingClientRect().top) {
                section.current.scrollIntoView({ block: 'start' })
              }
              setSelected(key)
            }}
          >
            {key === 'pinned' ? <Pin size={14} aria-hidden /> : <ColumnIcon column={key} />}
            <Text as="span" variant="body-emphasis-sm" tone="inherit">{label}</Text>
            <Text as="span" variant="body-xs" tone="inherit" id={`${id}-${key}-count`} className={styles.count}>
              {counts[key]}
            </Text>
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-list`} aria-labelledby={`${id}-${selected}`} tabIndex={shown.length ? undefined : 0}>
        {shown.length ? (
          <ul className={styles.list} aria-label={tab.label}>
            {page.map(({ row, placement, pinned, pinKey, pinTitle, parentTitle }) => (
              <SingleCard key={row.cardKey} row={row} {...placement} now={now} {...handlers}
                pinned={pinned} pinKey={pinKey} pinTitle={pinTitle} parentTitle={parentTitle}
                polling={row.provider === 'dot' && dot?.state === 'ready' && dot.live === false}
                sessionExtensions={sessionExtensions} />
            ))}
          </ul>
        ) : <Text variant="body-sm" tone="secondary" className={styles.empty}>{tab.empty}</Text>}
        {page.length < shown.length && (
          <Button hierarchy="ghost" size="sm" onClick={() => setRecentLimit(limit => limit + RECENT_PAGE)}>
            Show more sessions
          </Button>
        )}
      </div>
    </section>
  )
}
