import { Button, Text, VStack } from '@orbit/design-system'
import { ChevronRight, Circle } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { DEFAULT_SHIFT_SETTINGS, type ShiftGroup, type ShiftItem, type ShiftRun, type ShiftRunItem, type ShiftSettings, type ShiftsState } from '../../shared/shifts'
import type { OrbitBridge } from '../../shared/types'
import { ColumnIcon } from '../board/status'
import { Section } from '../foryou/ForYou'
import taskStyles from '../foryou/ForYou.module.css'
import { LinkActions } from '../links/LinkActions'
import { useLandOn, type LandOn } from '../state/useFocusFlash'
import { useAction } from '../state/useAction'
import { AddBox } from './AddBox'
import { ShiftBrief } from './ShiftBrief'
import { ShiftGroupCard } from './ShiftGroupCard'
import { RunItemRow, ShiftItemRow, type FolderSource } from './ShiftItemRow'
import composerStyles from '../composer/SessionComposer.module.css'
import styles from './Shifts.module.css'
import { useShiftDrag } from './useShiftDrag'
import { findRun, useShiftRun, useShiftSettings } from './useShifts'
import { nightLine, pastLine, runningLine } from './words'

export interface ShiftsProps {
  bridge: Pick<OrbitBridge, 'shifts' | 'settings' | 'sessions' | 'onChange'>
  /** What the page shows (useShiftsState); null until the first read. */
  state: ShiftsState | null
  /** The run whose brief shows (the view's), when one is. */
  selectedRunId: string | undefined
  now: number
  /** A shift group to reveal by its `shift:<id>` key when the queue is shown. */
  focus?: LandOn | null
  onFocused?(): void
  /** Opens a run's brief, or goes back to the queue (undefined): the view follows, so the pick restores. */
  onSelectRun(runId: string | undefined): void
  /** Opens an item's session in Orbit, from a run's line or its brief. */
  onOpenSession(run: ShiftRun, item: ShiftRunItem): void
  /** Opens Settings > Shifts (the header's Night shift line). */
  onOpenSettings(): void
}

/**
 * The Shifts tab: a queue of work that runs later as ordinary sessions. Its head says when Night shift runs (a link to
 * Settings > Shifts); then the runs going now, each with its items and Stop; the groups as the Tasks page's group cards,
 * Night shift first; Queued, the items in no group; past runs, one line each, each opening its morning brief; and the
 * add box docked at the bottom, where work goes to Night shift unless another group or Queued is picked. Work drags as
 * the Tasks page's tasks do (useShiftDrag): onto an item in Queued to make a group of the two (its name opens), onto a
 * group to join it, onto Queued to leave its group. With a run picked, its brief shows in place of the queue.
 */
export function Shifts({ bridge, state, selectedRunId, now, focus, onFocused, onSelectRun, onOpenSession, onOpenSettings }: ShiftsProps) {
  const settings = useShiftSettings(bridge.settings, bridge.onChange)
  const listed = selectedRunId ? findRun(state, selectedRunId) : undefined
  // A run the state's recent ones leave out (an older brief, restored) is read by its id.
  const unlisted = useShiftRun(bridge, state !== null && selectedRunId && !listed ? selectedRunId : null)
  const picked = listed ?? unlisted ?? undefined
  // Keyed apart from the queue's, so a brief opens at its top, not at the queue's scroll.
  if (selectedRunId) {
    return (
      <div key={selectedRunId} className={styles.view}>
        <div className={styles.scroll}>
          {picked ? (
            <ShiftBrief run={picked} onBack={() => onSelectRun(undefined)} onOpenSession={(item) => onOpenSession(picked, item)} />
          ) : (
            unlisted === null && (
              <div className={styles.brief}>
                <Text variant="body-sm" tone="tertiary">
                  This run is gone
                </Text>
                <Button hierarchy="ghost" size="xs" className={styles.back} onClick={() => onSelectRun(undefined)}>
                  Back to Shifts
                </Button>
              </div>
            )
          )}
        </div>
      </div>
    )
  }
  return (
    <div key="queue" className={styles.view}>
      <div className={styles.scroll}>
        <Queue bridge={bridge} state={state} settings={settings} now={now} focus={focus} onFocused={onFocused} onSelectRun={onSelectRun} onOpenSession={onOpenSession} onOpenSettings={onOpenSettings} />
      </div>
      <div className={composerStyles.dock}>
        {/* Once both are read, so it never shows the wrong model or where the work goes. */}
        <div className={styles.measure}>{settings && state && <AddBox bridge={bridge} groups={state.groups} settings={settings} />}</div>
      </div>
    </div>
  )
}

/** The page above the add box: its head, Running, the groups, Queued and Past. */
function Queue({ bridge, state, settings, now, focus, onFocused, onSelectRun, onOpenSession, onOpenSettings }: Omit<ShiftsProps, 'selectedRunId'> & { settings: ShiftSettings | null }) {
  // A drop's failure shows at the top of the list; a group a drop made opens its name.
  const dropAction = useAction()
  const pageRef = useRef<HTMLDivElement>(null)
  useLandOn(pageRef, focus, state !== null, onFocused)
  const [naming, setNaming] = useState<string | null>(null)
  const drag = useShiftDrag({ group: bridge.shifts.group, move: bridge.shifts.move, run: dropAction.run, onGrouped: (g) => setNaming(g.id) })
  const folders: FolderSource = useMemo(() => ({ recent: bridge.sessions.folders, choose: bridge.sessions.chooseFolder }), [bridge.sessions])
  const groups = state?.groups ?? []
  const queued = state?.queued ?? []
  const active = state?.active ?? []
  const past = state?.past ?? []

  const row = (item: ShiftItem) => (
    <ShiftItemRow
      key={item.id}
      item={item}
      shiftModel={settings ?? DEFAULT_SHIFT_SETTINGS}
      folders={folders}
      drag={drag.source(item)}
      drop={item.groupId === null ? drag.item(item) : undefined}
      onUpdate={bridge.shifts.update}
      onRemove={bridge.shifts.remove}
    />
  )
  // Dissolving moves each item back to Queued; the last one out takes the group away.
  const dissolve = async (group: ShiftGroup & { items: ShiftItem[] }) => {
    for (const item of group.items) await bridge.shifts.move(item.id, null)
  }

  return (
    <div ref={pageRef} className={taskStyles.page}>
      <div className={taskStyles.head}>
        <Text variant="heading-h3" as="h1">
          Shifts
        </Text>
        {settings && (
          <Button hierarchy="ghost" size="sm" endIcon={<ChevronRight />} className={styles.night} onClick={onOpenSettings}>
            {nightLine(settings)}
          </Button>
        )}
      </div>
      {dropAction.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={taskStyles.notice}>
          {dropAction.error}
        </Text>
      )}
      {active.length > 0 && (
        <Section label="Running" icon={<ColumnIcon column="working" spin />} count={active.length}>
          {active.map((run) => (
            <RunningRun key={run.id} bridge={bridge} run={run} now={now} onOpenSession={(item) => onOpenSession(run, item)} />
          ))}
        </Section>
      )}
      {groups.length > 0 && (
        <VStack as="ul" gap="padding-xl" aria-label="Shift groups">
          {groups.map((group) => (
            <ShiftGroupCard
              key={group.id}
              group={group}
              row={row}
              onStart={(g) => bridge.shifts.start(g.id)}
              onRename={bridge.shifts.rename}
              onDissolve={dissolve}
              drop={drag.group(group)}
              naming={naming === group.id}
              onNamed={() => setNaming(null)}
            />
          ))}
        </VStack>
      )}
      <Section label="Queued" drop={drag.section('queued')} icon={<Circle size={14} aria-hidden className={taskStyles.openIcon} />} count={queued.length}>
        {queued.length > 0 ? (
          queued.map(row)
        ) : (
          <li className={taskStyles.empty}>
            <Text variant="body-sm" tone="tertiary">
              Nothing queued. Work here waits until you drag it into a shift.
            </Text>
          </li>
        )}
      </Section>
      {past.length > 0 && (
        <Section label="Past" icon={<ColumnIcon column="previous" />} count={past.length}>
          {past.map((run) => (
            <li key={run.id} className={taskStyles.row}>
              <div className={taskStyles.line}>
                <button type="button" className={`${taskStyles.line} ${styles.pastRow}`} onClick={() => onSelectRun(run.id)}>
                  <Text variant="body-md" as="span" className={taskStyles.textLine}>
                    {pastLine(run)}
                  </Text>
                  <ChevronRight size={14} aria-hidden className={styles.pastArrow} />
                </button>
                <LinkActions kind="shift" objectKey={run.id} />
              </div>
            </li>
          ))}
        </Section>
      )}
    </div>
  )
}

/** A run going now: its line (name, when it started, how far it got) with Stop, then its items with their states. */
function RunningRun({ bridge, run, now, onOpenSession }: { bridge: Pick<OrbitBridge, 'shifts'>; run: ShiftRun; now: number; onOpenSession(item: ShiftRunItem): void }) {
  const stop = useAction()
  return (
    <li className={styles.run} aria-label={run.name}>
      <div className={taskStyles.line}>
        <Text variant="body-emphasis-sm" as="span" className={`${taskStyles.textLine} ${styles.runName}`}>
          {runningLine(run, now)}
        </Text>
        <LinkActions kind="shift" objectKey={run.id} />
        <Button hierarchy="secondary" size="xs" disabled={stop.busy} onClick={() => void stop.run(() => bridge.shifts.stop(run.id))}>
          Stop
        </Button>
      </div>
      {stop.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {stop.error}
        </Text>
      )}
      <ul className={taskStyles.rows} aria-label={`Items in ${run.name}`}>
        {run.items.map((item) => (
          <RunItemRow key={item.id} item={item} onOpenSession={onOpenSession} />
        ))}
      </ul>
    </li>
  )
}
