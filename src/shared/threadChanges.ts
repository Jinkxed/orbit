import type { ThreadItem, ThreadToolCall } from './thread'

const sameStrings = (a?: string[], b?: string[]): boolean =>
  a === b || (!!a && !!b && a.length === b.length && a.every((value, i) => value === b[i]))

const sameCalls = (a: ThreadToolCall[], b: ThreadToolCall[]): boolean =>
  a === b || (a.length === b.length && a.every((c, i) => c.name === b[i]!.name && c.summary === b[i]!.summary))

/** Whether two items have the same ID and all the same thread content. */
export function sameItem(a: ThreadItem, b: ThreadItem): boolean {
  if (a === b) return true
  if (a.id !== b.id) return false
  if (a.kind === 'tools' || b.kind === 'tools') {
    return a.kind === 'tools' && b.kind === 'tools' && sameCalls(a.calls, b.calls)
  }
  if (a.kind === 'shell' || b.kind === 'shell') {
    return a.kind === 'shell' && b.kind === 'shell' && a.at === b.at && a.command === b.command && a.stdout === b.stdout && a.stderr === b.stderr
  }
  if (a.kind === 'user' && b.kind === 'user') {
    if (a.imagesOmitted !== b.imagesOmitted || !sameStrings(a.images, b.images) || !sameStrings(a.files, b.files)) return false
  }
  if (a.kind === 'assistant' && b.kind === 'assistant' && !sameStrings(a.files, b.files)) return false
  return a.kind === b.kind && a.text === b.text && a.at === b.at
}

/** Copy `count` items from the previous thread at `from` into the result at `at`. */
type ReusedRange = { at: number; from: number; count: number }

/** Keep the ends of the previous thread. In the middle, fill the gaps between reuse ranges with `items` in order. */
export type ThreadChanges = { prefix: number; suffix: number; items: ThreadItem[]; reuse?: ReusedRange[] }

// Identity tokens carry no reference to an array. A notice view can use a proof even after its raw array is collected.
const identities = new WeakMap<ThreadItem[], object>()
function identity(items: ThreadItem[]) {
  let token = identities.get(items)
  if (!token) identities.set(items, token = {})
  return token
}

interface PrefixProof { before: object; count: number }
interface InsertedNotice { index: number; item: Extract<ThreadItem, { kind: 'notice' }> }
const verified = new WeakMap<ThreadItem[], PrefixProof>()
const decorated = new WeakMap<ThreadItem[], { source: object; length: number; proof?: PrefixProof; notices: InsertedNotice[] }>()

/** Record a prefix already proved unchanged by transcript materialization. */
export function rememberThreadPrefix(before: ThreadItem[], after: ThreadItem[], count: number): void {
  if (count > 0 && before !== after) verified.set(after, { before: identity(before), count })
}

/** Carry raw item provenance through a notice projection without holding the raw snapshot. */
export function rememberThreadNotices(source: ThreadItem[], view: ThreadItem[], notices: InsertedNotice[]): void {
  decorated.set(view, { source: identity(source), length: source.length, proof: verified.get(source), notices })
}

function verifiedPrefix(before: ThreadItem[], after: ThreadItem[]): number {
  const old = decorated.get(before)
  const next = decorated.get(after)
  const source = old?.source ?? (next ? identity(before) : identities.get(before))
  const destination = next?.source ?? (old ? identity(after) : undefined)
  const prior = old?.proof ?? verified.get(before)
  const proof = next?.proof ?? verified.get(after)
  // A preliminary reply and the provider's replacement can both extend the same raw transcript.
  const shared = prior && proof && prior.before === proof.before ? Math.min(prior.count, proof.count) : 0
  const raw = source && destination === source
    ? Math.min(old?.length ?? before.length, next?.length ?? after.length)
    : proof && proof.before === source ? proof.count : shared
  if (!raw || (!old && !next)) return raw
  for (let i = 0; ; i++) {
    const limit = raw + i
    const a = old?.notices[i]
    const b = next?.notices[i]
    const at = Math.min(a?.index ?? Infinity, b?.index ?? Infinity)
    if (at > limit) return limit
    if (!a || !b || a.index !== b.index || !sameItem(a.item, b.item)) return at
  }
}

export function threadChanges(before: ThreadItem[], after: ThreadItem[]): ThreadChanges {
  if (before === after) return { prefix: before.length, suffix: 0, items: [] }
  const sharedLength = Math.min(before.length, after.length)
  let prefix = verifiedPrefix(before, after)
  while (prefix < sharedLength && sameItem(before[prefix]!, after[prefix]!)) prefix++
  let suffix = 0
  while (suffix < sharedLength - prefix && sameItem(before[before.length - 1 - suffix]!, after[after.length - 1 - suffix]!)) suffix++
  const beforeEnd = before.length - suffix
  const afterEnd = after.length - suffix
  if (prefix === beforeEnd || prefix === afterEnd) return { prefix, suffix, items: after.slice(prefix, afterEnd) }

  const items: ThreadItem[] = []
  let reuse: ReusedRange[] | undefined
  let positions: Map<string, number> | undefined
  for (let at = prefix; at < afterEnd; at++) {
    const item = after[at]!
    const aligned = at < beforeEnd ? before[at] : undefined
    // Index the middle once an ID shifts. Aligned edits and a new tail need no index.
    if (!positions && aligned && aligned.id !== item.id) {
      positions = new Map()
      for (let from = prefix; from < beforeEnd; from++) positions.set(before[from]!.id, from)
    }
    const from = aligned?.id === item.id ? at : positions?.get(item.id)
    if (from === undefined || !sameItem(before[from]!, item)) {
      items.push(item)
      continue
    }
    reuse ??= []
    const last = reuse.at(-1)
    if (last && last.at + last.count === at && last.from + last.count === from) last.count++
    else reuse.push({ at, from, count: 1 })
  }
  return reuse ? { prefix, suffix, items, reuse } : { prefix, suffix, items }
}

export function applyThreadChanges(before: ThreadItem[], { prefix, suffix, items, reuse }: ThreadChanges): ThreadItem[] {
  const suffixStart = before.length - suffix
  if (prefix === suffixStart && items.length === 0 && !reuse?.length) return before

  const result = before.slice(0, prefix)
  let nextItem = 0
  for (const { at, from, count } of reuse ?? []) {
    while (result.length < at) result.push(items[nextItem++]!)
    for (let i = from; i < from + count; i++) result.push(before[i]!)
  }
  for (; nextItem < items.length; nextItem++) result.push(items[nextItem]!)
  for (let i = suffixStart; i < before.length; i++) result.push(before[i]!)
  return result
}
