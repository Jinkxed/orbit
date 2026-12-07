import { useCallback, useState, useSyncExternalStore } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { Attachment } from '../../shared/attachments'

/**
 * A file attached to the message being written: what is sent (any file but an inline image with its file name), with
 * an id for its tile and its remove button.
 */
export type PendingAttachment = Attachment & { id: number }

/**
 * What a draft holds: the message's text, its attached files, the files still being read (count and bytes), why the
 * last file was left out (if one was), and whether a send of it is going out.
 */
interface DraftState {
  text: string
  files: PendingAttachment[]
  reading: { count: number; bytes: number }
  problem: string | null
  sending: boolean
}

/**
 * A composer's unsent message, held by what outlives the view the box sits in (Home's, by the shell), so a box that
 * mounts again finds it. Every change is written here at once and published: a read or a send that finishes after its
 * box has gone (a started session opens its thread first) still lands, and a box mounted again meanwhile shows it.
 */
export interface Draft extends DraftState {
  listeners: Set<() => void>
}

export const newDraft = (): Draft => ({
  text: '',
  files: [],
  reading: { count: 0, bytes: 0 },
  problem: null,
  sending: false,
  listeners: new Set(),
})

/** Writes `change` to the draft and tells every box showing it. */
export function updateDraft(draft: Draft, change: Partial<DraftState>) {
  Object.assign(draft, change)
  for (const listener of draft.listeners) listener()
}

/** The draft a composer writes to: the one it is given, else its own, which goes with the box. */
export function useDraftHolder(draft: Draft | undefined): Draft {
  const [own] = useState(newDraft)
  return draft ?? own
}

/** The draft's current value of `key`, re-rendering when an update changes it. */
export function useDraftValue<K extends keyof DraftState>(draft: Draft, key: K): DraftState[K] {
  const subscribe = useCallback(
    (listener: () => void) => {
      draft.listeners.add(listener)
      return () => void draft.listeners.delete(listener)
    },
    [draft],
  )
  return useSyncExternalStore(subscribe, () => draft[key])
}

/** The box's text, kept in its draft. */
export function useDraft(draft: Draft): [string, Dispatch<SetStateAction<string>>] {
  const text = useDraftValue(draft, 'text')
  const setText = useCallback<Dispatch<SetStateAction<string>>>(
    (next) => updateDraft(draft, { text: typeof next === 'function' ? next(draft.text) : next }),
    [draft],
  )
  return [text, setText]
}
