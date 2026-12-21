// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { quitButton, quitChoiceAt, quitDialog, restartDialog, QuitGuard, type QuitChoice } from '../../src/main/quitGuard'
import { deferred } from '../deferred'

const settle = () => new Promise((r) => setTimeout(r, 0))

/**
 * A guard over a settable turn count whose dialog answers when `answer` or `fail` is called, and whose quit preparation
 * (letting runs go) ends when `letGo` or `failLetGo` is called.
 */
function setup(active = 2, probe?: () => Promise<boolean>) {
  let turns = active
  let dialog = deferred<QuitChoice>()
  const prep = deferred()
  const deps = {
    probe,
    activeTurns: () => turns,
    ask: vi.fn(() => {
      dialog = deferred<QuitChoice>()
      return dialog.promise
    }),
    hide: vi.fn(),
    quit: vi.fn(),
    prepare: vi.fn(() => prep.promise),
    quitDropped: vi.fn(),
  }
  return {
    guard: new QuitGuard(deps),
    deps,
    setTurns: (n: number) => (turns = n),
    letGo: async () => {
      prep.resolve()
      await settle()
    },
    failLetGo: async () => {
      prep.reject(new Error('let go failed'))
      await settle()
    },
    answer: async (c: QuitChoice) => {
      dialog.resolve(c)
      await settle()
    },
    fail: async () => {
      dialog.reject(new Error('dialog failed'))
      await settle()
    },
  }
}

describe('QuitGuard', () => {
  it('probes before counting at quit, on choosing idle, and when work ends', async () => {
    const probe = vi.fn(async () => true)
    const t = setup(0, probe)
    t.guard.holds()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(t.deps.prepare).not.toHaveBeenCalled()
    t.setTurns(1)
    await settle()
    expect(t.deps.ask).toHaveBeenCalledWith(1)
    await t.answer('idle')
    expect(probe).toHaveBeenCalledTimes(2)
    t.setTurns(0)
    t.guard.turnEnded()
    expect(probe).toHaveBeenCalledTimes(3)
    expect(t.deps.quit).not.toHaveBeenCalled()
    t.guard.activated()
    await settle()
    expect(t.deps.quit).not.toHaveBeenCalled()
  })

  it('with no turn running, prepares the quit without asking, holds it meanwhile, then quits and lets the teardown through', async () => {
    const t = setup(0)
    expect(t.guard.quitting).toBe(false)
    expect(t.guard.holds()).toBe(true)
    expect(t.deps.ask).not.toHaveBeenCalled()
    expect(t.deps.prepare).toHaveBeenCalledTimes(1)
    expect(t.guard.quitting).toBe(true)
    expect(t.deps.quit).not.toHaveBeenCalled()
    await t.letGo()
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
    expect(t.guard.holds()).toBe(false)
    expect(t.deps.prepare).toHaveBeenCalledTimes(1)
  })

  it('a second quit while the quit is prepared is held, preparing nothing twice', async () => {
    const t = setup(0)
    t.guard.holds()
    expect(t.guard.holds()).toBe(true)
    expect(t.deps.prepare).toHaveBeenCalledTimes(1)
    await t.letGo()
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
  })

  it('a preparation that fails still quits, and says why', async () => {
    const t = setup(0)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    t.guard.holds()
    await t.failLetGo()
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
    expect(t.guard.holds()).toBe(false)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('let go failed'))
    error.mockRestore()
  })

  it('holds a quit while turns run and asks with the count', () => {
    const { guard, deps } = setup(3)
    expect(guard.holds()).toBe(true)
    expect(deps.ask).toHaveBeenCalledWith(3)
  })

  it('a second quit while the dialog is open is held without a second dialog', () => {
    const { guard, deps } = setup()
    guard.holds()
    expect(guard.holds()).toBe(true)
    expect(deps.ask).toHaveBeenCalledTimes(1)
  })

  it('quit anyway quits, and the quit it starts is prepared without asking again', async () => {
    const t = setup()
    t.guard.holds()
    await t.answer('quit')
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
    expect(t.deps.hide).not.toHaveBeenCalled()
    expect(t.guard.holds()).toBe(true)
    expect(t.deps.ask).toHaveBeenCalledTimes(1)
    expect(t.deps.prepare).toHaveBeenCalledTimes(1)
    await t.letGo()
    expect(t.deps.quit).toHaveBeenCalledTimes(2)
    expect(t.guard.holds()).toBe(false)
  })

  it('hide keeps the turns running and asks again on the next quit', async () => {
    const t = setup()
    t.guard.holds()
    await t.answer('hide')
    expect(t.deps.hide).toHaveBeenCalledTimes(1)
    expect(t.deps.quit).not.toHaveBeenCalled()
    t.setTurns(0)
    t.guard.turnEnded()
    expect(t.deps.quit).not.toHaveBeenCalled()
    t.setTurns(1)
    expect(t.guard.holds()).toBe(true)
    expect(t.deps.ask).toHaveBeenCalledTimes(2)
  })

  it('only hide drops the quit Chad asked for: quit when idle and quit anyway keep it', async () => {
    for (const choice of ['quit', 'idle'] as const) {
      const t = setup()
      t.guard.holds()
      await t.answer(choice)
      expect(t.deps.quitDropped).not.toHaveBeenCalled()
    }
    const t = setup()
    t.guard.holds()
    await t.answer('hide')
    expect(t.deps.quitDropped).toHaveBeenCalledTimes(1)
  })

  it('quit when idle hides, waits through turns ending, and quits when the last one ends', async () => {
    const t = setup(2)
    t.guard.holds()
    await t.answer('idle')
    expect(t.deps.hide).toHaveBeenCalledTimes(1)
    t.setTurns(1)
    t.guard.turnEnded()
    expect(t.deps.quit).not.toHaveBeenCalled()
    t.setTurns(0)
    t.guard.turnEnded()
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
    expect(t.guard.holds()).toBe(true)
    expect(t.deps.ask).toHaveBeenCalledTimes(1)
  })

  it('quit when idle quits at once when the turns ended while the dialog was open', async () => {
    const t = setup(1)
    t.guard.holds()
    t.setTurns(0)
    await t.answer('idle')
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
    expect(t.deps.hide).not.toHaveBeenCalled()
  })

  it('coming back to Orbit drops a pending quit when idle, and the quit Chad asked for', async () => {
    const t = setup(1)
    t.guard.holds()
    await t.answer('idle')
    t.guard.activated()
    expect(t.deps.quitDropped).toHaveBeenCalledTimes(1)
    t.setTurns(0)
    t.guard.turnEnded()
    expect(t.deps.quit).not.toHaveBeenCalled()
  })

  it('coming back to Orbit while the quit dialog is up (Cmd-Tab away and back) drops nothing', async () => {
    const t = setup(1)
    t.guard.holds()
    t.guard.activated()
    expect(t.deps.quitDropped).not.toHaveBeenCalled()
    await t.answer('idle')
    t.setTurns(0)
    t.guard.turnEnded()
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
  })

  it('standing down after quit anyway, before its quit lands (the restart it was for failed): the next quit asks again', async () => {
    const t = setup(2)
    t.guard.holds()
    await t.answer('quit')
    t.guard.standDown()
    expect(t.guard.holds()).toBe(true)
    expect(t.deps.ask).toHaveBeenCalledTimes(2)
    expect(t.deps.prepare).not.toHaveBeenCalled()
  })

  it.each(['while it is prepared', 'once it was'] as const)('a quit going ahead cannot stand down %s: its runs were let go, so it goes through', async (when) => {
    const t = setup(0)
    t.guard.holds()
    if (when === 'once it was') await t.letGo()
    t.guard.standDown()
    expect(t.guard.quitting).toBe(true)
    if (when === 'while it is prepared') {
      expect(t.guard.holds()).toBe(true)
      await t.letGo()
    }
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
    expect(t.guard.holds()).toBe(false)
    expect(t.deps.ask).not.toHaveBeenCalled()
  })

  it('coming back to Orbit while the quit is prepared drops nothing: the quit, and a restart it is for, go ahead', async () => {
    const t = setup(0)
    t.guard.holds()
    t.guard.activated()
    expect(t.deps.quitDropped).not.toHaveBeenCalled()
    await t.letGo()
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
  })

  it('standing down drops a pending quit when idle: turns ending no longer quit Orbit', async () => {
    const t = setup(1)
    t.guard.holds()
    await t.answer('idle')
    t.guard.standDown()
    t.setTurns(0)
    t.guard.turnEnded()
    expect(t.deps.quit).not.toHaveBeenCalled()
  })

  it.each(['quit', 'idle'] as const)('standing down while the dialog is open (the updater failed first): its later %s answer neither quits nor arms a quit', async (choice) => {
    const t = setup(1)
    t.guard.holds()
    t.guard.standDown()
    t.setTurns(0)
    await t.answer(choice)
    expect(t.deps.quit).not.toHaveBeenCalled()
    t.guard.turnEnded()
    expect(t.deps.quit).not.toHaveBeenCalled()
    // The next quit asks again.
    t.setTurns(1)
    expect(t.guard.holds()).toBe(true)
    expect(t.deps.ask).toHaveBeenCalledTimes(2)
  })

  it.each(['quit', 'idle'] as const)('standing down while the dialog is open, with turns still running: its later %s answer arms nothing for when they end', async (choice) => {
    const t = setup(2)
    t.guard.holds()
    t.guard.standDown()
    await t.answer(choice)
    expect(t.deps.quit).not.toHaveBeenCalled()
    t.setTurns(0)
    t.guard.turnEnded()
    expect(t.deps.quit).not.toHaveBeenCalled()
  })

  it('standing down while the dialog is open: a later hide still hides', async () => {
    const t = setup(1)
    t.guard.holds()
    t.guard.standDown()
    await t.answer('hide')
    expect(t.deps.hide).toHaveBeenCalledTimes(1)
    expect(t.deps.quit).not.toHaveBeenCalled()
  })

  it('a system shutdown is never held: the quit is prepared at once, and its end quits no second time', async () => {
    const t = setup(4)
    t.guard.allow()
    expect(t.deps.prepare).toHaveBeenCalledTimes(1)
    expect(t.guard.quitting).toBe(true)
    expect(t.guard.holds()).toBe(false)
    expect(t.deps.ask).not.toHaveBeenCalled()
    await t.letGo()
    expect(t.deps.quit).not.toHaveBeenCalled()
  })

  it('a system shutdown while the quit is prepared: the teardown is no longer held, and the preparation quits no second time', async () => {
    const t = setup(0)
    t.guard.holds()
    t.guard.allow()
    expect(t.deps.prepare).toHaveBeenCalledTimes(1)
    expect(t.guard.holds()).toBe(false)
    await t.letGo()
    expect(t.deps.quit).not.toHaveBeenCalled()
  })

  it('a dialog that fails hides rather than quitting', async () => {
    const t = setup()
    t.guard.holds()
    await t.fail()
    expect(t.deps.hide).toHaveBeenCalledTimes(1)
    expect(t.deps.quit).not.toHaveBeenCalled()
    expect(t.guard.holds()).toBe(true)
  })
})

describe('quit dialog', () => {
  it('requires an explicit click for a restart into the named update and defaults to cancellation', () => {
    const options = restartDialog('1.2.4')
    expect(options.message).toContain('1.2.4')
    expect(options.detail).toContain('terminals')
    expect(options.buttons).toEqual(['Cancel', 'Restart When Idle'])
    expect(options.defaultId).toBe(0)
    expect(options.cancelId).toBe(0)
  })

  it('Enter picks quit when idle and Esc picks hide, so neither key stops a turn', () => {
    const d = quitDialog(2)
    expect(quitChoiceAt(d.defaultId!)).toBe('idle')
    expect(quitChoiceAt(d.cancelId!)).toBe('hide')
    expect(d.buttons![quitButton('quit')]).toBe('Quit anyway')
  })

  it('an unknown response hides', () => {
    expect(quitChoiceAt(99)).toBe('hide')
  })

  it('names the background task count and says Claude and Codex sessions keep running, but not a turn in a Claude terminal', () => {
    expect(quitDialog(1).message).toBe('1 background task is still running')
    expect(quitDialog(3).message).toBe('3 background tasks are still running')
    expect(quitDialog(3).detail).toBe('Quitting now stops them. Claude and Codex sessions keep running, except a turn in a Claude terminal.')
  })
})

describe('connector idle quit', () => {
  it('rechecks for work that began after confirmation and before the first idle check', async () => {
    vi.useFakeTimers()
    try {
      const { guard, deps } = setup(0)
      let busy = false
      guard.restartWhenIdle(() => busy, vi.fn())
      busy = true
      await vi.advanceTimersByTimeAsync(0)
      expect(deps.prepare).not.toHaveBeenCalled()
      busy = false
      await vi.advanceTimersByTimeAsync(1_000)
      expect(deps.prepare).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['manual quit', 'system shutdown'] as const)('a %s supersedes a restart still waiting for idle', async (action) => {
    vi.useFakeTimers()
    try {
      const { guard, deps } = setup(1)
      const cancel = vi.fn()
      guard.restartWhenIdle(() => false, cancel)
      if (action === 'manual quit') {
        expect(guard.holds()).toBe(true)
        expect(deps.ask).toHaveBeenCalledWith(1)
      } else {
        guard.allow()
        expect(deps.prepare).toHaveBeenCalledTimes(1)
      }
      expect(cancel).toHaveBeenCalledTimes(1)
      await vi.runOnlyPendingTimersAsync()
      expect(deps.quit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
