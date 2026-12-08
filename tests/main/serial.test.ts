// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { coalesced, serialByKey } from '../../src/main/serial'
import { deferred } from '../deferred'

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

describe('coalesced', () => {
  it('runs one at a time: calls made during a run share one more run after it, and wait for it', async () => {
    const held = deferred()
    let runs = 0
    const run = coalesced(async () => {
      runs++
      if (runs === 1) await held.promise
    })
    const first = run()
    const second = run()
    const third = run()
    await flush()
    expect(runs).toBe(1)
    held.resolve()
    await Promise.all([first, second, third])
    expect(runs).toBe(2)
    // Nothing asked meanwhile: the next call is a run of its own.
    await run()
    expect(runs).toBe(3)
  })

  it('never loses a call made as a run finishes: one made at any step after its last await gets a run of its own', async () => {
    // One trial per microtask step after the run's last await, through the step the run is cleared in and past it.
    for (let step = 0; step < 12; step++) {
      const held = deferred()
      let starts = 0
      const run = coalesced(async () => {
        starts++
        if (starts === 1) await held.promise
      })
      const first = run()
      const late = deferred<{ at: number; after: number }>()
      const afterSteps = (left: number): void =>
        queueMicrotask(() => {
          if (left > 0) return afterSteps(left - 1)
          const at = starts
          void run().then(() => late.resolve({ at, after: starts }))
        })
      void held.promise.then(() => afterSteps(step))
      held.resolve()
      await first
      const { at, after } = await late.promise
      expect(after, `a call ${step} steps after the last await`).toBeGreaterThan(at)
    }
  })

  it('starts no further run once stopped, and says when each run ended', async () => {
    const held = deferred()
    let stopped = false
    let runs = 0
    let settled = 0
    const run = coalesced(
      async () => {
        runs++
        await held.promise
      },
      { stopped: () => stopped, settled: () => settled++ },
    )
    const first = run()
    void run()
    stopped = true
    held.resolve()
    await first
    expect(runs).toBe(1)
    expect(settled).toBe(1)
  })

  it('a run that rejects rejects its callers and leaves the next call free to run', async () => {
    let fail = true
    const run = coalesced(async () => {
      if (fail) throw new Error('boom')
    })
    await expect(run()).rejects.toThrow('boom')
    fail = false
    await expect(run()).resolves.toBeUndefined()
  })
})
