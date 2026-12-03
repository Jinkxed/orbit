// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Every synchronous read the gate makes: on the main thread, one stalled volume would hold the whole app. */
const syncReads = vi.hoisted(() => [] as string[])
vi.mock('node:fs', async (actual) => {
  const fs = await actual<typeof import('node:fs')>()
  const counted = <T extends (...args: never[]) => unknown>(name: string, fn: T) =>
    ((...args: Parameters<T>) => {
      syncReads.push(`${name} ${String(args[0])}`)
      return fn(...args)
    }) as T
  const wrapped = { ...fs, statSync: counted('statSync', fs.statSync), readFileSync: counted('readFileSync', fs.readFileSync) }
  return { ...wrapped, default: wrapped }
})

const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const { setBackgroundAccess } = await import('../../src/main/backgroundAccess')
const { gitDataMayBeTouched } = await import('../../src/main/git/progress')

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-gate-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe("git progress's gate on where a repository keeps its data", () => {
  it('reads the .git, its pointer and alternates off the main thread, never synchronously', async () => {
    const guarded = join(root, 'Documents')
    mkdirSync(join(guarded, 'app/.git/worktrees/feat'), { recursive: true })
    const wt = join(root, 'wt')
    mkdirSync(join(wt, 'src'), { recursive: true })
    writeFileSync(join(wt, '.git'), `gitdir: ${guarded}/app/.git/worktrees/feat\n`)
    const clone = join(root, 'clone')
    mkdirSync(join(clone, '.git/objects/info'), { recursive: true })
    writeFileSync(join(clone, '.git/objects/info/alternates'), `${join(root, 'elsewhere/.git/objects')}\n`)
    setBackgroundAccess((p) => !p.startsWith(guarded))
    syncReads.length = 0
    expect(await gitDataMayBeTouched(join(wt, 'src'), undefined)).toBe(false)
    expect(await gitDataMayBeTouched(clone, undefined)).toBe(true)
    expect(syncReads).toEqual([])
  })
})
