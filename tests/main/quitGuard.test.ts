// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { quitButton, quitChoiceAt, quitDialog, QuitGuard, type QuitChoice } from '../../src/main/quitGuard'
import { deferred } from '../deferred'

const settle = () => new Promise((r) => setTimeout(r, 0))

/** A guard over a settable turn count whose dialog answers when `answer` or `fail` is called. */
function setup(active = 2) {
  let turns = active
  let dialog = deferred<QuitChoice>()
  const deps = {
    activeTurns: () => turns,
    ask: vi.fn(() => {
      dialog = deferred<QuitChoice>()
      return dialog.promise
    }),
    hide: vi.fn(),
    quit: vi.fn(),
    quitDropped: vi.fn(),
  }
  return {
    guard: new QuitGuard(deps),
    deps,
    setTurns: (n: number) => (turns = n),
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
  it('lets a quit through when no turn runs, without asking', () => {
    const { guard, deps } = setup(0)
    expect(guard.holds()).toBe(false)
    expect(deps.ask).not.toHaveBeenCalled()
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

  it('quit anyway quits, and the quit it starts passes the guard', async () => {
    const t = setup()
    t.guard.holds()
    await t.answer('quit')
    expect(t.deps.quit).toHaveBeenCalledTimes(1)
    expect(t.deps.hide).not.toHaveBeenCalled()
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
    expect(t.guard.holds()).toBe(false)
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

  it('standing down after quit anyway (the restart it was for failed): the next quit asks again', async () => {
    const t = setup(2)
    t.guard.holds()
    await t.answer('quit')
    expect(t.guard.holds()).toBe(false)
    t.guard.standDown()
    expect(t.guard.holds()).toBe(true)
    expect(t.deps.ask).toHaveBeenCalledTimes(2)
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

  it('a system shutdown is never held', () => {
    const t = setup(4)
    t.guard.allow()
    expect(t.guard.holds()).toBe(false)
    expect(t.deps.ask).not.toHaveBeenCalled()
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
  it('Enter picks quit when idle and Esc picks hide, so neither key stops a turn', () => {
    const d = quitDialog(2)
    expect(quitChoiceAt(d.defaultId!)).toBe('idle')
    expect(quitChoiceAt(d.cancelId!)).toBe('hide')
    expect(d.buttons![quitButton('quit')]).toBe('Quit anyway')
  })

  it('an unknown response hides', () => {
    expect(quitChoiceAt(99)).toBe('hide')
  })

  it('names the turn count', () => {
    expect(quitDialog(1).message).toBe('1 turn is still running')
    expect(quitDialog(3).message).toBe('3 turns are still running')
  })
})
