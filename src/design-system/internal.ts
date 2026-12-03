import { useMemo, type KeyboardEvent, type MutableRefObject, type Ref, type RefCallback } from 'react'

/** Joins class names, skipping the empty ones. */
export const cx = (...names: (string | false | null | undefined)[]): string => names.filter(Boolean).join(' ')

/** A callback ref that feeds every ref given, for a component that keeps its own ref and forwards the caller's. */
export function useRefs<T>(...refs: (Ref<T> | undefined)[]): RefCallback<T> {
  // The refs themselves are the dependencies: a new callback only when one of them changes.
  return useMemo(() => (node: T | null) => refs.forEach((ref) => assign(ref, node)), refs)
}

function assign<T>(ref: Ref<T> | undefined, node: T | null) {
  if (typeof ref === 'function') ref(node)
  else if (ref) (ref as MutableRefObject<T | null>).current = node
}

/** A component that must be named for assistive tech: by `aria-label`, `aria-labelledby`, or both. */
export type Named = { 'aria-label': string; 'aria-labelledby'?: string } | { 'aria-label'?: string; 'aria-labelledby': string }

const STEPS: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }

/**
 * Where a key moves within a ring of items: the arrows step and wrap, Home and End go to the ends. From an item
 * outside the ring (a disabled one), a step lands on the nearer end. Undefined for any other key.
 */
function stepThrough<T>(ring: readonly T[], from: T, key: string): T | undefined {
  if (ring.length === 0) return undefined
  if (key === 'Home') return ring[0]
  if (key === 'End') return ring.at(-1)
  const step = STEPS[key]
  if (step === undefined) return undefined
  const at = ring.indexOf(from)
  if (at < 0) return step > 0 ? ring[0] : ring.at(-1)
  return ring[(at + step + ring.length) % ring.length]
}

export interface KeyChoice<T extends HTMLElement> {
  /** The group's items in order: a selector for the group's own children, or the items themselves. */
  items: string | readonly T[]
  /** Whether the keys may land on an item; by default, one that is not `:disabled`. */
  isEnabled?: (item: T) => boolean
  /** Takes the item the keys moved focus to. */
  onChoose: (item: T) => void
}

/**
 * The keys of a group with one tab stop (ToggleGroup, VerticalTabs, RadioGroup): an arrow, Home or End focuses the
 * next enabled item and hands it to `onChoose`. A key handled already, or from outside the items, passes by.
 */
export function chooseByKey<T extends HTMLElement>(event: KeyboardEvent<HTMLElement>, { items, isEnabled = isOpen, onChoose }: KeyChoice<T>) {
  if (event.defaultPrevented) return
  const all = typeof items === 'string' ? [...event.currentTarget.querySelectorAll<T>(`:scope > ${items}`)] : items
  const from = event.target as T
  if (!all.includes(from)) return
  const to = stepThrough(all.filter(isEnabled), from, event.key)
  if (!to) return
  event.preventDefault()
  to.focus()
  onChoose(to)
}

const isOpen = (item: HTMLElement) => !item.matches(':disabled')
