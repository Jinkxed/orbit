import { Button, Text } from '@orbit/design-system'
import { useState } from 'react'
import { errorMessage } from '../../shared/errors'
import { modelKey } from '../../shared/models'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { NIGHT_GROUP_ID, type NewShiftItem, type ShiftLink } from '../../shared/shifts'
import type { AgentChoice, OrbitBridge, Provider } from '../../shared/types'
import boardStyles from '../board/Board.module.css'
import { folderName } from '../board/folders'
import shared from '../shared.module.css'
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

/** What a box's Add to a shift puts in Night shift: an item with no check (its editor on Shifts can give it one). */
export type ShiftAdd = Omit<NewShiftItem, 'check' | 'groupId'>

/** Why an add from a box with no folder (Scratch, or none chosen) is refused. */
export const NO_SHIFT_FOLDER = 'Choose a folder to run it in'

/** A box's picked model and effort as an item's: none picked (null) leaves both to the shift model. */
export const shiftModelOf = (picked: AgentChoice | null): Pick<ShiftAdd, 'model' | 'effort'> =>
  picked ? { model: modelKey(picked.model, picked.provider), effort: picked.effort } : { model: null, effort: null }

/** Whether a provider's sessions take shift work: it works on this Mac and keeps more than one conversation (never the dot). */
export const shiftable = (provider: Provider): boolean => PROVIDER_TRAITS[provider].local && !PROVIDER_TRAITS[provider].oneConversation

/** What the line under a box says after Add to a shift: the folder the item went to, or why it was refused. */
export type ShiftAddLine = { added: string } | { error: string }

/**
 * A prompt box's Add to a shift: `add` puts the item `make` gives in Night shift through `shifts`, one at a time
 * (`busy` while one goes), resolving whether it went (the box then lets its words go); main trims the words and refuses
 * none. `line` says how the last one went until the next try, or until `clear`.
 */
export function useAddToShift() {
  const action = useAction()
  const [line, setLine] = useState<ShiftAddLine | null>(null)
  const add = async (shifts: Pick<OrbitBridge['shifts'], 'add'>, make: () => ShiftAdd | Promise<ShiftAdd>): Promise<boolean> => {
    setLine(null)
    return action.run(async () => {
      try {
        const item = await make()
        await shifts.add({ ...item, check: '', groupId: NIGHT_GROUP_ID })
        setLine({ added: item.folder })
      } catch (err) {
        setLine({ error: errorMessage(err) })
        throw err
      }
    })
  }
  return { add, busy: action.busy, line, clear: () => setLine(null) }
}

/**
 * Under a box after Add to a shift: "Added to Night shift in <folder>" with Open Shifts, or why it was refused. The
 * folder is named because Tell Tasks' box shows none of its own.
 */
export function ShiftAdded({ line, onOpenShifts }: { line: ShiftAddLine | null; onOpenShifts(): void }) {
  if (line === null) return null
  if ('error' in line) {
    return (
      <div className={styles.added} role="alert">
        <Text variant="body-sm" tone="system-destructive" as="span">
          {line.error}
        </Text>
      </div>
    )
  }
  return (
    <div className={styles.added} role="status">
      <Text variant="body-xs" tone="tertiary" as="span" className={shared.verbatim}>
        Added to Night shift in {folderName(line.added)}
      </Text>
      <Button hierarchy="ghost" size="xs" onClick={onOpenShifts}>
        Open Shifts
      </Button>
    </div>
  )
}
