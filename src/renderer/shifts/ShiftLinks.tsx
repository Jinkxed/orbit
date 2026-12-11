import { Button, Text } from '@orbit/design-system'
import { useState } from 'react'
import { NIGHT_GROUP_ID, type ShiftLink } from '../../shared/shifts'
import type { OrbitBridge, Run } from '../../shared/types'
import boardStyles from '../board/Board.module.css'
import { useAction } from '../state/useAction'
import styles from './ShiftLinks.module.css'

/**
 * A card's shift, under its title: "Night shift: Working" on an item's own session, "Added to Night shift: Done" on the
 * thread the work came from, a link to the run on the Shifts tab, made as the card's "Waiting on you in X" line
 * (WaitingLine). Its accessible name is its text, so it never repeats the title's "Open X".
 */
export function ShiftLine({ link, onView }: { link: ShiftLink; onView(shiftRunId: string): void }) {
  return (
    <button type="button" className={boardStyles.open} onClick={() => onView(link.shiftRunId)}>
      <Text variant="body-sm" tone="secondary" as="span" className={boardStyles.titleLine}>
        <span className={boardStyles.waitingLink}>{link.role === 'source' ? `Added to ${link.label}` : link.label}</span>
      </Text>
    </button>
  )
}

/**
 * A thread's shift, under its top row: on an item's own session "Shift session · Night shift: Working · View shift", on
 * the thread work was added from "Added to a shift · Night shift: Done · View shift".
 */
export function ShiftStrip({ link, onView }: { link: ShiftLink; onView(shiftRunId: string): void }) {
  return (
    <section aria-label="Shift" className={styles.strip}>
      <Text variant="body-sm" tone="secondary" as="span">
        {link.role === 'worker' ? 'Shift session' : 'Added to a shift'}
      </Text>
      <Text variant="body-sm" tone="tertiary" as="span" aria-hidden>
        ·
      </Text>
      <Text variant="body-sm" tone="tertiary" as="span">
        {link.label}
      </Text>
      <Button hierarchy="ghost" size="xs" onClick={() => onView(link.shiftRunId)}>
        View shift
      </Button>
    </section>
  )
}

/** What Add to a shift asks for when the thread's box is empty. */
export const CONTINUE_TASK = 'Continue the work in this session'

/**
 * A thread's Add to a shift: `add` puts the box's words (or, empty, CONTINUE_TASK) in Night shift, in the session's
 * folder and linked to its run, resolving whether they went (the box then lets them go). `added` once some went, until
 * the next try; `error` when one was refused.
 */
export function useAddToShift(shifts: Pick<OrbitBridge['shifts'], 'add'>, run: Pick<Run, 'id' | 'folder'> | null) {
  const action = useAction()
  const [added, setAdded] = useState(false)
  const add = async (text: string): Promise<boolean> => {
    if (!run) return false
    setAdded(false)
    return action.run(async () => {
      await shifts.add({ task: text.trim() || CONTINUE_TASK, folder: run.folder, model: null, effort: null, check: '', sourceRunId: run.id, groupId: NIGHT_GROUP_ID })
      setAdded(true)
    })
  }
  return { add, added, error: action.error }
}

/** Under the thread's box after Add to a shift: "Added to Night shift" with Open Shifts, or why it was refused. */
export function ShiftAdded({ added, error, onOpenShifts }: { added: boolean; error: string | null; onOpenShifts(): void }) {
  if (!added && !error) return null
  return (
    <div className={styles.added} role={error ? 'alert' : 'status'}>
      {error ? (
        <Text variant="body-sm" tone="system-destructive" as="span">
          {error}
        </Text>
      ) : (
        <>
          <Text variant="body-xs" tone="tertiary" as="span">
            Added to Night shift
          </Text>
          <Button hierarchy="ghost" size="xs" onClick={onOpenShifts}>
            Open Shifts
          </Button>
        </>
      )}
    </div>
  )
}
