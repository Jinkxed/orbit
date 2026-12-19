import { randomUUID } from 'node:crypto'
import { canonicalJson, isRecord, isUuid } from '../../shared/guards'

type Rule = boolean | number | string | readonly string[] | ((input: unknown) => boolean)
type Variant = Record<string, Rule>
export type Rules = { variants: readonly Variant[]; paged?: boolean }

export class ReadDenied extends Error {
  constructor() { super('denied') }
}

function plain(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === null || prototype === Object.prototype) && Reflect.ownKeys(value).every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return typeof key === 'string' && descriptor?.enumerable && Object.hasOwn(descriptor, 'value')
  })
}

function matches(value: unknown, rule: Rule): boolean {
  if (typeof rule === 'function') return rule(value)
  if (!Array.isArray(rule)) return value === rule
  return Array.isArray(value) && value.length === rule.length && Reflect.ownKeys(value).length === rule.length + 1 &&
    rule.every((field, i) => Object.getOwnPropertyDescriptor(value, i)?.value === field)
}

type Chain = { key: string; cursor?: string; seen: Set<string> }

/** A host-owned allowlist and one-use continuation store for a single activation and verified connection.
 * Only the installed manifest supplies rules. The guest never sees a provider cursor. */
export function readProfile<K extends string>(operations: Record<K, Rules>) {
  const pending = new Map<string, Chain>()

  function request(input: unknown) {
    if (!plain(input) || Object.keys(input).length !== 2 || typeof input.operation !== 'string' ||
      !Object.hasOwn(operations, input.operation) || !plain(input.args)) throw new ReadDenied()
    const operation = input.operation as K
    const rules = operations[operation]
    const args = input.args
    const continued = rules.paged && Object.hasOwn(args, 'cursor')
    const variant = rules.variants.find(rule =>
      Object.keys(args).length === Object.keys(rule).length + (continued ? 1 : 0) &&
      Object.entries(rule).every(([key, check]) => Object.hasOwn(args, key) && matches(args[key], check)))
    if (!variant) throw new ReadDenied()

    // Reconstruct arguments. Predicates accept primitives only, field lists use the host's exact order.
    const approved = Object.fromEntries(Object.entries(variant).map(([key, rule]) =>
      [key, typeof rule === 'function' ? args[key] : rule]))
    const key = canonicalJson([operation, approved])
    let chain: Chain = { key, seen: new Set() }
    if (continued) {
      if (!isUuid(args.cursor)) throw new ReadDenied()
      const previous = pending.get(args.cursor)
      if (previous?.key !== key) throw new ReadDenied()
      pending.delete(args.cursor)
      chain = previous
      approved.cursor = chain.cursor
    }

    function next(cursor: string | null) {
      if (!cursor) return {}
      if (!rules.paged || cursor.length > 4096 || chain.seen.has(cursor) || chain.seen.size >= 199) {
        throw new Error('Invalid provider page')
      }
      const token = randomUUID()
      chain.seen.add(cursor)
      if (pending.size >= 256) pending.delete(pending.keys().next().value!)
      pending.set(token, { ...chain, cursor })
      return { cursor: token }
    }
    return { operation, args: approved, next, index: rules.variants.indexOf(variant) }
  }

  return { request, clear: () => pending.clear() }
}
