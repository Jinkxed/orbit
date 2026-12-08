// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { coalesced, joinByKey, joinInFlight, serialByKey, stoppableByKey } from '../../src/main/serial'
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

describe('joinByKey', () => {
  it('a call while its key runs answers that run, another key runs apart, and a settled key starts afresh', async () => {
    const join = joinByKey<string>()
    const a = deferred<number>()
    const b = deferred<number>()
    let started = 0
    const first = join('a', () => (started++, a.promise))
    const joined = join('a', () => (started++, Promise.resolve(99)))
    const other = join('b', () => (started++, b.promise))
    expect(started).toBe(2)
    a.resolve(1)
    b.resolve(2)
    expect([await first, await joined, await other]).toEqual([1, 1, 2])
    expect(await join('a', async () => (started++, 3))).toBe(3)
    expect(started).toBe(3)
  })

  it('a rejected run rejects every joined caller and is forgotten', async () => {
    const join = joinInFlight(async () => {
      throw new Error('boom')
    })
    await expect(Promise.all([join(), join()])).rejects.toThrow('boom')
    let ran = false
    const again = joinInFlight(async () => (ran = true))
    await again()
    expect(ran).toBe(true)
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

describe('stoppableByKey', () => {
  /** A run that ends when its Stop aborts, answering 'stopped', or when `done` resolves. */
  const until = (done: Promise<unknown>) => (stop: AbortSignal) =>
    new Promise<string>((resolve) => {
      stop.addEventListener('abort', () => resolve('stopped'))
      void done.then(() => resolve('done'))
    })
  const never = new Promise<never>(() => {})

  it('joins a call to the run for its key, as joinByKey', async () => {
    const runs = stoppableByKey<string>()
    const held = deferred()
    let starts = 0
    const fn = (stop: AbortSignal) => (starts++, until(held.promise)(stop))
    const a = runs.run('k', fn)
    const b = runs.run('k', fn)
    held.resolve()
    expect(await a).toBe('done')
    expect(await b).toBe('done')
    expect(starts).toBe(1)
  })

  it("stop aborts the run's signal and forgets the key at once: a later call starts afresh, not joining the stopped run", async () => {
    const runs = stoppableByKey<string>()
    const signals: AbortSignal[] = []
    const fn = (stop: AbortSignal) => (signals.push(stop), until(never)(stop))
    const first = runs.run('k', fn)
    expect(runs.stop('k')).toBe(true)
    expect(signals[0]!.aborted).toBe(true)
    expect(await first).toBe('stopped')
    const second = runs.run('k', fn)
    await flush()
    expect(signals).toHaveLength(2)
    expect(signals[1]!.aborted).toBe(false)
    expect(runs.stop('k')).toBe(true)
    expect(await second).toBe('stopped')
    expect(runs.stop('k')).toBe(false)
  })

  it('a stopped run that winds down late does not clear the new run that took its key', async () => {
    const runs = stoppableByKey<string>()
    const slow = deferred()
    const first = runs.run('k', async () => slow.promise)
    runs.stop('k')
    let starts = 0
    const second = runs.run('k', (stop) => (starts++, until(never)(stop)))
    slow.resolve()
    await first
    // Still the second run's key: a call joins it rather than starting a third.
    void runs.run('k', async () => (starts++, 'third'))
    await flush()
    expect(starts).toBe(1)
    runs.stopAll()
    expect(await second).toBe('stopped')
  })

  it('stopAll (the quit) stops every run, whatever its key', async () => {
    const runs = stoppableByKey<string>()
    const all = ['install:claude', 'signIn:claude', 'cowork:importPlugins'].map((k) => runs.run(k, until(never)))
    runs.stopAll()
    expect(await Promise.all(all)).toEqual(['stopped', 'stopped', 'stopped'])
  })

  it("stopAll answers once every stopped run settled, its cleanup included, whether it resolved or rejected", async () => {
    const runs = stoppableByKey<string>()
    const cleanedUp = deferred()
    const order: string[] = []
    // An install whose Stop ends its step at once, then cleans up (removes its staging copy, detaches) before it answers.
    void runs.run('install:codex', async (stop) => {
      await until(never)(stop)
      await cleanedUp.promise
      order.push('install cleaned up')
    })
    runs.run('signIn:claude', async (stop) => {
      await until(never)(stop)
      throw new Error('stopped badly')
    }).catch(() => {})
    const all = runs.stopAll()
    void all.then(() => order.push('stopAll settled'))
    await flush()
    expect(order).toEqual([])
    cleanedUp.resolve()
    await all
    expect(order).toEqual(['install cleaned up', 'stopAll settled'])
    // With nothing running, it answers at once.
    await expect(runs.stopAll()).resolves.toBeUndefined()
  })

  it('stopAll (the quit) also waits for a run stopped by hand that is still cleaning up, though its key is forgotten', async () => {
    const runs = stoppableByKey<string>()
    const cleanedUp = deferred()
    const order: string[] = []
    void runs.run('install:codex', async (stop) => {
      await until(never)(stop)
      await cleanedUp.promise
      order.push('install cleaned up')
    })
    expect(runs.stop('install:codex')).toBe(true)
    // Forgotten for a retry: the key starts afresh, and a second Stop finds nothing.
    expect(runs.stop('install:codex')).toBe(false)
    const all = runs.stopAll()
    void all.then(() => order.push('stopAll settled'))
    await flush()
    expect(order).toEqual([])
    cleanedUp.resolve()
    await all
    expect(order).toEqual(['install cleaned up', 'stopAll settled'])
    // Once it settled it is held no longer: a later quit answers at once.
    await expect(runs.stopAll()).resolves.toBeUndefined()
  })

  it('a run that throws at once rejects its caller and forgets its key', async () => {
    const runs = stoppableByKey<string>()
    await expect(
      runs.run('k', () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(runs.stop('k')).toBe(false)
  })
})
