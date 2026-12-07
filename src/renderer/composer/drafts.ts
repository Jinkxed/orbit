import { useCallback, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'

/** Where a composer keeps its unsent text across unmounts: a ref held by what outlives the view the box sits in. */
export interface Draft {
  current: string
}

/**
 * The box's text, starting from `draft` and written to it as it is set; without one, plain state that goes with the
 * box. A plain value is written at once, not on the next render: a send that clears the box often resolves after
 * the box has gone (a started session opens its thread first), and that clear must still land.
 */
export function useDraft(draft: Draft | undefined): [string, Dispatch<SetStateAction<string>>] {
  const [text, setState] = useState(() => draft?.current ?? '')
  const setText = useCallback<Dispatch<SetStateAction<string>>>(
    (next) => {
      if (typeof next !== 'function') {
        if (draft) draft.current = next
        return setState(next)
      }
      setState((prev) => {
        const value = next(prev)
        if (draft) draft.current = value
        return value
      })
    },
    [draft],
  )
  return [text, setText]
}
