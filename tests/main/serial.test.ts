// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { serialByKey } from '../../src/main/serial'

/** A promise and the functions that settle it. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('serialByKey', () => {
  it('runs calls for one key one at a time, in call order, and returns each result', async () => {
    const serial = serialByKey<string>()
    const order: string[] = []
    const first = deferred()
    const a = serial('k', async () => {
      order.push('a start')
      await first.promise
      order.push('a end')
      return 'a'
    })
    const b = serial('k', async () => {
      order.push('b start')
      return 'b'
    })
    await flush()
    expect(order).toEqual(['a start'])
    first.resolve()
    expect(await a).toBe('a')
    expect(await b).toBe('b')
    expect(order).toEqual(['a start', 'a end', 'b start'])
  })

  it('runs calls for different keys side by side', async () => {
    const serial = serialByKey<string>()
    const order: string[] = []
    const held = deferred()
    const a = serial('one', async () => {
      order.push('one')
      await held.promise
    })
    const b = serial('two', async () => {
      order.push('two')
    })
    await b
    expect(order).toEqual(['one', 'two'])
    held.resolve()
    await a
  })

  it('is never poisoned by a rejection: the caller sees it and the next call still runs', async () => {
    const serial = serialByKey<string>()
    const failing = serial('k', () => Promise.reject(new Error('boom')))
    const next = serial('k', async () => 'after')
    await expect(failing).rejects.toThrow('boom')
    expect(await next).toBe('after')
  })

  it('a call made after the queue drained starts at once (the key was forgotten, not left waiting)', async () => {
    const serial = serialByKey<string>()
    await serial('k', async () => 1)
    await flush()
    let started = false
    const later = serial('k', async () => {
      started = true
    })
    await flush()
    expect(started).toBe(true)
    await later
  })

  it('a call made while the last one still runs waits for it, even after earlier ones settled', async () => {
    const serial = serialByKey<string>()
    await serial('k', async () => 1)
    const held = deferred()
    const order: string[] = []
    const a = serial('k', async () => {
      await held.promise
      order.push('a')
    })
    const b = serial('k', async () => {
      order.push('b')
    })
    await flush()
    expect(order).toEqual([])
    held.resolve()
    await Promise.all([a, b])
    expect(order).toEqual(['a', 'b'])
  })
})
