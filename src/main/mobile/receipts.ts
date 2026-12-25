import type { DatabaseSync } from 'node:sqlite'
import { DeliveryCancelledError } from '../providers/types'
import { waitAtMost } from '../timeout'

const deliveryLimit = 8
const outstandingLimit = deliveryLimit * 2
const receiptWaitMs = 250
type Delivery = { target: string; active: () => boolean; compatible: boolean; dispatched: boolean; cancel: AbortController }
type Deliveries = { current: Map<string, Delivery>; retiring: Set<Delivery> }
const deliveries = new WeakMap<DatabaseSync, Deliveries>()

export function retireInactiveDeliveries(db: DatabaseSync) {
  const pending = deliveries.get(db)
  if (!pending) return
  for (const [key, delivery] of pending.current) {
    if (delivery.active() || delivery.dispatched) continue
    pending.current.delete(key)
    // The native-write guard still fences providers that cannot interrupt preparation.
    // Count such promises until they settle so repeated grant replacement cannot pile them up.
    pending.retiring.add(delivery)
    delivery.cancel.abort(new DeliveryCancelledError('Mobile access changed'))
  }
}

export function deliveryRoom(db: DatabaseSync, key: string, target: string) {
  retireInactiveDeliveries(db)
  const pending = deliveries.get(db)
  if (!pending) return true
  if (pending.current.size >= deliveryLimit || pending.current.size + pending.retiring.size >= outstandingLimit ||
      pending.current.has(key)) return false
  for (const delivery of pending.current.values()) if (delivery.target === target) return false
  return true
}

export function deliveryPending(db: DatabaseSync, key: string) {
  const delivery = deliveries.get(db)?.current.get(key)
  return delivery?.compatible === true && delivery.active()
}

type DeliveryLease = { signal: AbortSignal; dispatched(): void }

// The caller reserves an unknown receipt before yielding. Only a live, opted-in
// operation can report progress, and the original promise settles the receipt once.
export async function withDeliveryReceipt<T>(db: DatabaseSync, key: string, target: string, pendingReceipt: unknown,
  active: () => boolean, deliver: (lease: DeliveryLease) => Promise<T>) {
  const pending = deliveries.get(db) ?? { current: new Map<string, Delivery>(), retiring: new Set<Delivery>() }
  deliveries.set(db, pending)
  const compatible = pendingReceipt === true
  const delivery = { target, active, compatible, dispatched: false, cancel: new AbortController() }
  pending.current.set(key, delivery)
  const result = deliver({ signal: delivery.cancel.signal, dispatched: () => { delivery.dispatched = true } }).finally(() => {
    if (pending.current.get(key) === delivery) pending.current.delete(key)
    pending.retiring.delete(delivery)
  })
  if (compatible && !await waitAtMost(result, receiptWaitMs)) return active() ? { status: 'sending' } : { status: 'denied' }
  return result
}
