import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { errorMessage } from '../../shared/errors'

// A status change moves the card to another section, so React remounts it. Keep its disclosure
// and pending provider action with the agent, and notify only the card that changed.
function createCard() {
  const listeners = new Set<() => void>()
  let state = { open: false, busy: false, error: '' }
  const update = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch }
    listeners.forEach(notify => notify())
  }
  return {
    focus: null as string | null,
    read: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    toggle: () => update({ open: !state.open }),
    async run(work: () => Promise<unknown>) {
      if (state.busy) return
      update({ busy: true, error: '' })
      try {
        await work()
        update({ busy: false })
      } catch (err) {
        update({ busy: false, error: errorMessage(err) })
      }
    },
  }
}

export type AgentCards = Map<string, ReturnType<typeof createCard>>

export function useCardState(id: string, cards?: AgentCards) {
  // During a move, the new row renders before the old one leaves the registry. Only mounted
  // overview cards retain state. A detail panel has its own controls.
  const [card] = useState(() => cards?.get(id) ?? createCard())
  const state = useSyncExternalStore(card.subscribe, card.read)
  const ref = useRef<HTMLLIElement>(null)
  useLayoutEffect(() => {
    cards?.set(id, card)
    const row = ref.current!
    const key = (button: Element) => button.getAttribute('data-card-action') ?? button.getAttribute('aria-label')
    if (card.focus && document.activeElement === document.body) {
      const buttons = Array.from(row.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
      const menu = card.focus === 'metric-list' && row.querySelector<HTMLButtonElement>('button[data-card-action="metric"][aria-haspopup="listbox"]')
      if (menu) menu.click()
      else (buttons.find(button => key(button) === card.focus) ?? buttons[0])?.focus()
    }
    card.focus = null
    return () => {
      cards?.delete(id)
      const active = document.activeElement
      if (active && row.contains(active)) {
        card.focus = active.getAttribute('role') === 'listbox' ? 'metric-list' : key(active) ?? 'title'
      }
    }
  }, [card, cards, id])
  return { ref, ...state, toggle: card.toggle, run: card.run }
}
