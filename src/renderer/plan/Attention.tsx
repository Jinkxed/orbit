import { Button, Text, useDropdown, VisuallyHidden } from '@orbit/design-system'
import { ChevronDown, CornerDownRight, Pin } from 'lucide-react'
import { type CSSProperties, memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { rowUrl } from '../links/directory'
import { rowTitle, type SessionFamily } from '../../shared/outside'
import { NEEDS_YOU_LABEL } from '../../shared/status'
import type { BoardLayout, OutsideRow } from '../../shared/types'
import { HOST, HostMark } from '../board/brands'
import { folderSummary } from '../board/folders'
import { STATUS_LABEL, STATUS_LOOK } from '../board/look'
import { CardIcon, ColumnIcon, DoneCheck } from '../board/status'
import { LinkActions } from '../links/LinkActions'
import { MenuList } from '../MenuList'
import { useAction } from '../state/useAction'
import { sameData } from '../state/shareRows'
import { rovingFocus } from '../tabs/rovingFocus'
import { attentionByFamily, attentionStatus, type AttentionItem, type AttentionTab } from './AttentionRows'
import styles from './Attention.module.css'

export interface AttentionProps {
  families: SessionFamily[]
  layout: BoardLayout
  onViewSession: (row: OutsideRow) => void
  onSetRowDone: (row: OutsideRow, done: boolean) => Promise<unknown>
  onUseReply: (row: OutsideRow, destination: 'day' | 'workflows') => void
}

type Actions = Pick<AttentionProps, 'onViewSession' | 'onSetRowDone' | 'onUseReply'>

const TABS = [
  { id: 'needs_you', label: 'Needs You', empty: 'No sessions need you right now.' },
  { id: 'working', label: 'Working', empty: 'No sessions are working right now.' },
  { id: 'recent', label: 'Recent', empty: 'No recent sessions.' },
  { id: 'pinned', label: 'Pinned', empty: 'No pinned sessions.' },
] as const

export function Attention({ families, layout, ...actions }: AttentionProps) {
  const [selected, setSelected] = useState<AttentionTab>('needs_you')
  const id = useId()
  const section = useRef<HTMLElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const latest = useRef(actions)
  useLayoutEffect(() => { latest.current = actions }, [actions])
  const handlers = useMemo<Actions>(() => ({
    onViewSession: row => latest.current.onViewSession(row),
    onSetRowDone: (row, done) => latest.current.onSetRowDone(row, done),
    onUseReply: (row, destination) => latest.current.onUseReply(row, destination),
  }), [])
  const classify = useMemo(() => attentionByFamily(layout), [layout])
  const sections = useMemo(() => families.map(classify), [families, classify])
  const counts = useMemo(() => {
    const counts = { needs_you: 0, working: 0, recent: 0, pinned: 0 }
    for (const section of sections) {
      for (const { id } of TABS) counts[id] += section.rows[id].length
    }
    return counts
  }, [sections])
  const shown = useMemo(() => sections.filter(({ rows }) => rows[selected].length).sort((a, b) => b.at - a.at), [sections, selected])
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
            {shown.map(({ key, rows }) => <FamilyRows key={key} items={rows[selected]} actions={handlers} />)}
          </ul>
        ) : <Text variant="body-sm" tone="secondary" className={styles.empty}>{tab.empty}</Text>}
      </div>
    </section>
  )
}

const FamilyRows = memo(function FamilyRows({ items, actions }: { items: AttentionItem[]; actions: Actions }) {
  return <>{items.map(item => <AttentionRow key={item.row.cardKey} item={item} actions={actions} />)}</>
})

type RowProps = { item: AttentionItem; actions: Actions }

const AttentionRow = memo(function AttentionRow({ item, actions }: RowProps) {
  const { row, parentTitle, pinned, placement } = item
  const title = rowTitle(row)
  const url = rowUrl(row)
  const { status, label } = attentionStatus(row, placement)
  const { busy, error, run } = useAction()
  const folder = row.folder && folderSummary(row.folder, row.extraFolders)
  const provider = row.route ?? row.provider

  return (
    <li className={styles.row} aria-label={title} style={{ '--state': STATUS_LOOK[status].color } as CSSProperties}>
      <div className={styles.band}>
        <button type="button" className={styles.open} aria-label={`Open ${title}`} onClick={() => actions.onViewSession(row)}>
          <CardIcon {...placement} />
          <Text as="span" variant="body-emphasis-sm" className={styles.title} title={title}>{title}</Text>
        </button>
        <div className={styles.actions}>
          {url && <LinkActions url={url} />}
          <DoneCheck
            title={title}
            done={placement.done}
            tooltip={placement.done ? 'Mark not done' : 'Mark done'}
            disabled={busy}
            onToggle={() => void run(() => actions.onSetRowDone(row, !placement.done))}
          />
        </div>
      </div>
      <div className={styles.details}>
        <Text as="span" variant="body-xs" tone="inherit" className={styles.state}>
          {placement.column === 'needs_you' && placement.reason ? NEEDS_YOU_LABEL[placement.reason] : label ?? STATUS_LABEL[status]}
        </Text>
        {placement.done && status !== 'done' && <Text as="span" variant="body-xs">Done</Text>}
        <Text as="span" variant="body-xs" tone="secondary" className={styles.host} title={folder ? folder.title : HOST[provider]}>
          <HostMark provider={provider} /><VisuallyHidden>{HOST[provider]}</VisuallyHidden>
          {folder && <span className={styles.title}>{folder.label}</span>}
        </Text>
        {pinned && <Text as="span" variant="body-xs" tone="secondary" className={styles.context}>
          <Pin aria-hidden size={11} />Pinned
        </Text>}
        <ReplyMenu title={title} onSelect={destination => actions.onUseReply(row, destination)} />
      </div>
      {parentTitle !== null && (
        <Text as="span" variant="body-xs" tone="secondary" className={styles.context} title={`Side session of ${parentTitle}`}>
          <CornerDownRight aria-hidden size={11} />
          <VisuallyHidden>Side session of </VisuallyHidden><span className={styles.title}>{parentTitle}</span>
        </Text>
      )}
      {error && <Text role="alert" variant="body-xs" tone="system-destructive" className={styles.error}>{error}</Text>}
    </li>
  )
}, (a, b) => a.actions === b.actions && a.item.row === b.item.row && a.item.parentTitle === b.item.parentTitle &&
  a.item.pinned === b.item.pinned && sameData(a.item.placement, b.item.placement))

function ReplyMenu({ title, onSelect }: { title: string; onSelect: (destination: 'day' | 'workflows') => void }) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const label = `Use latest reply from ${title}`
  return (
    <div ref={rootRef} className={styles.reply}>
      <Button
        ref={triggerRef}
        size="xs"
        hierarchy="ghost"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        endIcon={<ChevronDown />}
        onClick={() => setOpen(!open)}
      >
        Use reply
      </Button>
      {open && <MenuList className={styles.replyMenu} label={label} onClose={close} items={[
        { label: 'Use in day plan', onSelect: () => onSelect('day') },
        { label: 'Add to workflow inbox', onSelect: () => onSelect('workflows') },
      ]} />}
    </div>
  )
}
