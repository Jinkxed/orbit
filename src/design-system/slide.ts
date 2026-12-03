import { useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * Lays one highlight over a group's chosen item and glides it to the next item chosen, rather than redrawing it in
 * place. The group (`groupRef`) is positioned; its items are children carrying `data-value`; the highlight
 * (`highlightRef`) is an absolutely placed child that takes the chosen item's box (slide.module.css). It glides only
 * on a new choice: an item resizing, arriving, leaving or moving puts it in place at once. Without a chosen item it
 * hides.
 */
export function useSlidingHighlight(groupRef: RefObject<HTMLElement | null>, highlightRef: RefObject<HTMLElement | null>, value: string) {
  const shown = useRef<string>(undefined)

  useLayoutEffect(() => {
    const highlight = highlightRef.current
    if (!highlight) return
    if (shown.current !== undefined && shown.current !== value) highlight.dataset.glide = ''
    shown.current = value
    place(groupRef.current, highlight, value)
  }, [groupRef, highlightRef, value])

  useLayoutEffect(() => {
    const group = groupRef.current
    const highlight = highlightRef.current
    if (!group || !highlight) return
    const snap = () => {
      delete highlight.dataset.glide
      place(group, highlight, shown.current)
    }
    // The group and its items, never the highlight: its own size changes as it glides.
    const sizes = new ResizeObserver(snap)
    const watchItems = () => {
      sizes.disconnect()
      sizes.observe(group)
      for (const child of group.children) if (child !== highlight) sizes.observe(child)
    }
    const items = new MutationObserver(() => {
      watchItems()
      snap()
    })
    watchItems()
    items.observe(group, { childList: true })
    return () => {
      sizes.disconnect()
      items.disconnect()
    }
  }, [groupRef, highlightRef])
}

function place(group: HTMLElement | null, highlight: HTMLElement, value: string | undefined) {
  const item = [...(group?.children ?? [])].find((child): child is HTMLElement => child instanceof HTMLElement && child.dataset.value === value)
  highlight.hidden = !item
  if (!item) return
  Object.assign(highlight.style, {
    width: `${item.offsetWidth}px`,
    height: `${item.offsetHeight}px`,
    translate: `${item.offsetLeft}px ${item.offsetTop}px`,
  })
}
