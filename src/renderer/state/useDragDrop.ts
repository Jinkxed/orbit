import { useCallback, useEffect, useState } from 'react'
import type { DragEvent, HTMLAttributes } from 'react'

/** A drop target's handlers, and whether the item held over it now would be taken (to light it). */
export interface DropSpot {
  active: boolean
  props: HTMLAttributes<HTMLElement>
}

export interface DragDropOptions<Item, Target> {
  /** The type an item's drag carries; a drag without it (a file from Finder, another kind of item) is never taken. */
  type: string
  /** A target's key, unique on the page, for lighting the one the item is over. */
  targetId(t: Target): string
  /** What dropping `item` on `t` does; null when nothing, so the target refuses and the event passes to the one around it. */
  actionFor(item: Item, t: Target): (() => Promise<unknown>) | null
  /** A drop the target refuses whatever is dragged (a column refusing a drop that landed on a card in it). */
  refuses?(e: DragEvent, t: Target): boolean
  /** Runs a drop's action, showing its error (useAction's run). */
  run(work: () => Promise<unknown>): Promise<unknown>
}

/**
 * Native HTML5 drag and drop of one kind of item onto targets: `source` makes an element draggable as an item (its drag
 * carries `type` with `data`), `target` makes one a drop target that lights while the dragged item held over it would
 * be taken and runs the drop's action on a drop, one drop at a time. A target that would do nothing (actionFor null,
 * refuses, or a drop still running) never lights up and lets the event pass to the target around it. Any drag's end
 * anywhere in the window lets go of the item.
 */
export function useDragDrop<Item, Target>({ type, targetId, actionFor, refuses, run }: DragDropOptions<Item, Target>) {
  const [dragged, setDragged] = useState<Item | null>(null)
  // The target the dragged item is over, lit while it would take the drop.
  const [over, setOver] = useState<string | null>(null)
  // A drop's action is running: drops are one at a time, so until it settles every target refuses (and stays dark)
  // rather than take a drop that run would turn away.
  const [pending, setPending] = useState(false)

  const carries = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes(type)
  const actionOn = (e: DragEvent, t: Target) => (dragged !== null && !pending && carries(e) && !refuses?.(e, t) ? actionFor(dragged, t) : null)

  const end = useCallback(() => {
    setDragged(null)
    setOver(null)
  }, [])

  const live = dragged !== null
  useEffect(() => {
    if (!live) return
    window.addEventListener('dragend', end)
    return () => window.removeEventListener('dragend', end)
  }, [live, end])

  /** Makes an element draggable as `item`. */
  const source = useCallback((item: Item, data: string): HTMLAttributes<HTMLElement> & { draggable: boolean } => ({
    draggable: true,
    onDragStart: (e) => {
      // A source inside another (a row in a group's card) drags alone.
      e.stopPropagation()
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(type, data)
      }
      setDragged(item)
    },
    onDragEnd: end,
  }), [type, end])

  /** Makes an element a drop target for `t`. */
  const target = (t: Target): DropSpot => {
    const id = targetId(t)
    return {
      active: over === id,
      props: {
        onDragOver: (e) => {
          if (!actionOn(e, t)) return
          e.preventDefault()
          e.stopPropagation()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          if (over !== id) setOver(id)
        },
        onDragLeave: (e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === id ? null : o))
        },
        onDrop: (e) => {
          const action = actionOn(e, t)
          if (!action) return
          e.preventDefault()
          e.stopPropagation()
          end()
          setPending(true)
          void run(action).finally(() => setPending(false))
        },
      },
    }
  }

  return { source, target, dragging: live }
}
