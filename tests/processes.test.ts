import { describe, expect, it, vi } from 'vitest'
import { waitUntil } from './processes'

describe('waitUntil', () => {
  it('retries until the check passes', async () => {
    let calls = 0
    await waitUntil(() => {
      calls++
      expect(calls).toBe(3)
    })
    expect(calls).toBe(3)
  })

  it('fails at once when the process it waits on exits, with how it exited and the last check failure', async () => {
    let exit!: (code: number) => void
    const exited = new Promise<number>((r) => (exit = r))
    const waiting = waitUntil(() => expect('nothing yet').toBe('output'), exited)
    exit(3)
    await expect(waiting).rejects.toThrow(/it exited \(3\).*expected 'nothing yet' to be 'output'/)
  })

  it('names a failure of what it waits on', async () => {
    await expect(waitUntil(() => expect(1).toBe(2), Promise.reject(new Error('spawn ENOENT')))).rejects.toThrow(/it failed \(spawn ENOENT\)/)
  })

  it('runs on the real clock, so a faked clock is never moved by its polls', async () => {
    vi.useFakeTimers()
    try {
      const before = Date.now()
      let calls = 0
      await waitUntil(() => {
        calls++
        expect(calls).toBe(4)
      })
      expect(Date.now()).toBe(before)
    } finally {
      vi.useRealTimers()
    }
  })
})
