// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { deliveryRoom, withDeliveryReceipt } from '../../../src/main/mobile/receipts'
import { deferred } from '../../deferred'

it('bounds outstanding preparation across successive inactive grants', async () => {
  const db = new DatabaseSync(':memory:')
  const held = Array.from({ length: 16 }, () => deferred())
  const operations: Promise<unknown>[] = []
  try {
    for (let generation = 0; generation < 2; generation++) {
      let active = true
      for (let i = 0; i < 8; i++) {
        const key = String(i)
        expect(deliveryRoom(db, key, key)).toBe(true)
        operations.push(withDeliveryReceipt(db, key, key, false, () => active, () => held[generation * 8 + i]!.promise))
      }
      expect(deliveryRoom(db, 'additional', 'additional')).toBe(false)
      active = false
    }
    expect(deliveryRoom(db, '0', '0')).toBe(false)
    held[0]!.resolve()
    await operations[0]
    expect(deliveryRoom(db, '0', '0')).toBe(true)
  } finally {
    for (const work of held) work.resolve()
    await Promise.all(operations)
    db.close()
  }
})
