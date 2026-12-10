import { Button, Text, VerticalTabs } from '@orbit/design-system'
import { Plus } from 'lucide-react'
import { useState } from 'react'
import { shiftCounts, type ShiftItemView, type ShiftState, type ShiftView } from '../../shared/shifts'
import type { OrbitBridge } from '../../shared/types'
import { ColumnHead, ColumnIcon } from '../board/status'
import { ShiftDetail } from './ShiftDetail'
import { ShiftSheet } from './ShiftSheet'
import styles from './Shifts.module.css'
import { useShift } from './useShifts'
import { listWhen, needsYouWords } from './words'

export interface ShiftsProps {
  bridge: Pick<OrbitBridge, 'shifts' | 'settings' | 'sessions' | 'onChange'>
  /** The shifts listed, newest first (useShifts); null until the first read. */
  shifts: ShiftView[] | null
  /** The shift picked (the view's), when one is. */
  selectedId: string | undefined
  /** Codex can run workers (shiftsCanStart): New shift is offered. */
  canStart: boolean
  now: number
  /** Picks a shift, or none (Back at narrow widths): the view follows, so the pick restores. */
  onSelect(shiftId: string | undefined): void
  /** Opens an item's worker session in Orbit. */
  onOpenSession(shift: ShiftView, item: ShiftItemView): void
  /** Opens the thread a shift was handed off from. */
  onOpenSource(shift: ShiftView): void
}

/** The list's sections, in page order, each with the board column whose icon heads it. */
const SECTIONS: { state: ShiftState; label: string; column: 'working' | 'recent' | 'previous' }[] = [
  { state: 'active', label: 'Active', column: 'working' },
  { state: 'upcoming', label: 'Upcoming', column: 'recent' },
  { state: 'past', label: 'Past', column: 'previous' },
]

/**
 * The Shifts tab: the shifts in a rail (Active, Upcoming and Past) beside the picked one's return brief. With none
 * picked, the first shift's brief shows. One picked that the list leaves out (older, nothing in it waiting on Chad) is
 * read by its id and joins the rail; it is never stood in for by another, and one with no shift left says so. At narrow
 * widths the rail and the brief take turns: the list, then a shift's brief with Back. New shift opens the handoff sheet
 * with no thread behind it.
 */
export function Shifts({ bridge, shifts, selectedId, canStart, now, onSelect, onOpenSession, onOpenSource }: ShiftsProps) {
  const [sheet, setSheet] = useState(false)
  const list = shifts ?? []
  const listed = selectedId ? list.find((s) => s.id === selectedId) : undefined
  const unlisted = useShift(bridge, shifts !== null && selectedId && !listed ? selectedId : null)
  const picked = listed ?? unlisted ?? undefined
  // Older than every listed shift, it goes last in its section.
  const rail = unlisted ? [...list, unlisted] : list
  const sections = SECTIONS.map((section) => ({ ...section, rows: rail.filter((s) => s.state === section.state) })).filter(({ rows }) => rows.length > 0)
  const shown = selectedId ? picked : sections[0]?.rows[0]
  const newShift = canStart && (
    <Button hierarchy="secondary" size="xs" startIcon={<Plus />} onClick={() => setSheet(true)}>
      New shift
    </Button>
  )
  return (
    <div className={styles.page}>
      <div className={styles.frame} data-picked={picked ? 'true' : undefined}>
        <nav className={styles.rail} aria-label="Shifts">
          <div className={styles.railHead}>
            <Text variant="heading-h3" as="h1">
              Shifts
            </Text>
            {newShift}
          </div>
          {shifts !== null && list.length === 0 && (
            <Text variant="body-sm" tone="tertiary" className={styles.empty}>
              No shifts yet
            </Text>
          )}
          {sections.map(({ state, label, column, rows }) => (
            <div key={state} className={styles.section}>
              <ColumnHead icon={<ColumnIcon column={column} />} label={label} count={rows.length} className={styles.sectionHead} />
              <VerticalTabs
                aria-label={label}
                className={styles.tabs}
                items={rows.map((shift) => ({ value: shift.id, label: <span className={styles.rowTitle}>{shift.title}</span>, summary: rowLine(shift, now) }))}
                value={shown?.id ?? ''}
                onValueChange={onSelect}
                // VerticalTabs ignores a click on its chosen tab. With none picked the first shift is chosen, and at
                // narrow widths its brief is not showing, so a click on it picks it.
                onClick={(e) => {
                  const tab = (e.target as HTMLElement).closest<HTMLElement>('[role="tab"]')
                  if (!picked && tab?.dataset.value && tab.dataset.value === shown?.id) onSelect(shown.id)
                }}
              />
            </div>
          ))}
        </nav>
        <div className={styles.detail}>
          {shown ? (
            <ShiftDetail
              key={shown.id}
              bridge={bridge}
              shift={shown}
              now={now}
              onBack={() => onSelect(undefined)}
              onOpenSession={(item) => onOpenSession(shown, item)}
              onOpenSource={onOpenSource}
            />
          ) : selectedId ? (
            unlisted === null && (
              <Text variant="body-sm" tone="tertiary" className={styles.emptyDetail}>
                This shift is gone
              </Text>
            )
          ) : (
            shifts !== null && (
              <div className={styles.emptyDetail}>
                <Text variant="body-sm" tone="tertiary">
                  {canStart ? 'Hand off work to Codex to finish and check while you are away.' : 'Shifts run on Codex, which is not installed.'}
                </Text>
                {newShift}
              </div>
            )
          )}
        </div>
      </div>
      {sheet && (
        <ShiftSheet
          bridge={bridge}
          source={null}
          onClose={() => setSheet(false)}
          onConfirmed={(shift) => {
            setSheet(false)
            onSelect(shift.id)
          }}
        />
      )}
    </div>
  )
}

/** A shift's line in the rail, under its title: when, and what waits on Chad. */
function rowLine(shift: ShiftView, now: number): string {
  const { needsYou } = shiftCounts(shift)
  return [listWhen(shift, now), needsYou > 0 && needsYouWords(needsYou)].filter(Boolean).join(' · ')
}
