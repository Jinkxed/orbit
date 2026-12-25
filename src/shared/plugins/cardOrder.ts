import { isRecord } from '../guards'

export const MAX_CARD_ORDER_EDITS = 16

/** Internal Projects transport. Public guest calls still return a complete order. */
export type CardOrderEdit = {
  baseRevision: number
  remove: string[]
  /** Insert or move each root before its anchor, in the supplied sequence. Null means append. */
  place: { root: string; before: string | null }[]
}

const opaqueRoot = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

/** Validate and apply atomically. Undefined tells the caller to request a full snapshot. */
export function applyCardOrder(order: string[], expected: number, edit: unknown, changed: string[]): string[] | undefined {
  if (!isRecord(edit) || !Number.isSafeInteger(expected) || edit.baseRevision !== expected ||
    !Array.isArray(edit.remove) || !Array.isArray(edit.place) ||
    edit.remove.length + edit.place.length > MAX_CARD_ORDER_EDITS) return
  const next = [...order]
  const touched = new Set<string>()
  const supplied = new Set(changed)
  for (const root of edit.remove) {
    if (!opaqueRoot(root) || touched.has(root) || supplied.has(root)) return
    const at = next.indexOf(root)
    if (at < 0) return
    touched.add(root)
    next.splice(at, 1)
  }
  for (const entry of edit.place) {
    if (!isRecord(entry) || !opaqueRoot(entry.root) || touched.has(entry.root) ||
      (entry.before !== null && !opaqueRoot(entry.before))) return
    const at = next.indexOf(entry.root)
    if (at >= 0) next.splice(at, 1)
    else if (!supplied.has(entry.root)) return
    const to = entry.before === null ? next.length : next.indexOf(entry.before)
    if (to < 0) return
    next.splice(to, 0, entry.root)
    touched.add(entry.root)
  }
  const surviving = new Set(next)
  if (changed.some(root => !surviving.has(root))) return
  return next
}
