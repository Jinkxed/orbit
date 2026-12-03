// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setBackgroundAccess } from '../../src/main/backgroundAccess'
import { checkGuardedRoot, FOLDER_CHECK_MS, FOLDER_GRANTS_KEY, FolderGrants, macOSBlocks } from '../../src/main/folderGrant'
import { openDb } from '../../src/main/store/db'
import { getSetting } from '../../src/main/store/settings'

const errno = (code: string) => Object.assign(new Error(code), { code })

describe('macOSBlocks', () => {
  it('blocks only on EPERM: a folder Orbit lists is granted, and one gone is nothing Chad can allow', async () => {
    const answers: Record<string, () => Promise<unknown>> = {
      '/h/Documents': async () => ['a'],
      '/h/Desktop': () => Promise.reject(errno('EPERM')),
      '/h/Gone': () => Promise.reject(errno('ENOENT')),
    }
    const { blocks } = macOSBlocks((path) => answers[path]!())
    expect(await blocks('/h/Documents')).toBe(false)
    expect(await blocks('/h/Desktop')).toBe(true)
    expect(await blocks('/h/Gone')).toBe(false)
  })

  it('checks each root once per window, then again', async () => {
    let at = 0
    const probed: string[] = []
    let readable = false
    const { blocks } = macOSBlocks(
      async (path) => {
        probed.push(path)
        if (!readable) throw errno('EPERM')
      },
      FOLDER_CHECK_MS,
      () => at,
    )
    expect(await blocks('/h/Documents')).toBe(true)
    // Chad allows it meanwhile: the answer stands for the window.
    readable = true
    at = FOLDER_CHECK_MS - 1
    expect(await blocks('/h/Documents')).toBe(true)
    expect(probed).toEqual(['/h/Documents'])
    // Another root is its own check.
    expect(await blocks('/h/Desktop')).toBe(false)
    at = FOLDER_CHECK_MS
    expect(await blocks('/h/Documents')).toBe(false)
    expect(probed).toEqual(['/h/Documents', '/h/Desktop', '/h/Documents'])
  })
})

describe('macOSBlocks while a check waits (a macOS privacy prompt Chad has not answered)', () => {
  it('lets the check under way stand however long it takes, and starts the window once it answers', async () => {
    let at = 0
    let answer: (err?: unknown) => void = () => {}
    const probed: string[] = []
    const { blocks } = macOSBlocks(
      (path) => {
        probed.push(path)
        return new Promise((resolve, reject) => (answer = (err) => (err ? reject(err) : resolve(undefined))))
      },
      FOLDER_CHECK_MS,
      () => at,
    )
    const first = blocks('/h/Documents')
    at = 5 * FOLDER_CHECK_MS
    expect(blocks('/h/Documents')).toBe(first)
    expect(probed).toEqual(['/h/Documents'])
    answer(errno('EPERM'))
    expect(await first).toBe(true)
    // The window runs from the answer, not from the ask.
    at += FOLDER_CHECK_MS - 1
    expect(await blocks('/h/Documents')).toBe(true)
    expect(probed).toHaveLength(1)
    at += 1
    void blocks('/h/Documents')
    expect(probed).toHaveLength(2)
  })

  it('says which root is still under way, and tells each key once when it settles', async () => {
    let answer: (err?: unknown) => void = () => {}
    const checks = macOSBlocks(() => new Promise((resolve, reject) => (answer = (err) => (err ? reject(err) : resolve(undefined)))))
    const told: string[] = []
    // No check under way: nothing to wait on.
    checks.whenSettled('/h/Documents', 'a', () => told.push('early'))
    expect(checks.pending('/h/Documents')).toBe(false)
    const blocked = checks.blocks('/h/Documents')
    expect(checks.pending('/h/Documents')).toBe(true)
    expect(checks.pending('/h/Desktop')).toBe(false)
    for (const key of ['a', 'a', 'b']) checks.whenSettled('/h/Documents', key, (b) => told.push(`${key}:${b}`))
    answer(errno('EPERM'))
    await blocked
    expect(checks.pending('/h/Documents')).toBe(false)
    expect(told).toEqual(['a:true', 'b:true'])
    checks.whenSettled('/h/Documents', 'c', () => told.push('late'))
    await Promise.resolve()
    expect(told).toEqual(['a:true', 'b:true'])
  })
})

describe('checkGuardedRoot', () => {
  const HOME = '/h'
  it("checks a guarded folder's root background work may not touch yet, and grants it only once the open got in", async () => {
    setBackgroundAccess((p) => !p.startsWith('/h/D'))
    const answers: Record<string, () => Promise<unknown>> = {
      '/h/Documents': async () => {},
      '/h/Desktop': () => Promise.reject(errno('EPERM')),
      '/h/Downloads': () => Promise.reject(errno('ENOENT')),
    }
    const probe = vi.fn((path: string) => answers[path]!())
    const checks = macOSBlocks(probe)
    const granted: string[] = []
    const grant = (root: string) => granted.push(root)
    expect(checkGuardedRoot(checks, '/h/Documents/app', HOME, grant)).toBe(true)
    expect(checkGuardedRoot(checks, '/h/Desktop/x', HOME, grant)).toBe(true)
    expect(checkGuardedRoot(checks, '/h/Downloads/y', HOME, grant)).toBe(true)
    // Outside every guarded folder, or in one background work may touch: no check.
    expect(checkGuardedRoot(checks, '/h/work/app', HOME, grant)).toBe(false)
    setBackgroundAccess(() => true)
    expect(checkGuardedRoot(checks, '/h/Documents/app', HOME, grant)).toBe(false)
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(3))
    await Promise.all(['/h/Documents', '/h/Desktop', '/h/Downloads'].map((r) => checks.blocks(r)))
    expect(granted).toEqual(['/h/Documents'])
  })
})

describe('macOSBlocks: which roots a check opened', () => {
  it('a root the check opened is opened; one macOS refuses, one gone, and one not checked yet are not', async () => {
    const answers: Record<string, () => Promise<unknown>> = {
      '/h/Documents': async () => {},
      '/h/Desktop': () => Promise.reject(errno('EPERM')),
      '/h/Downloads': () => Promise.reject(errno('ENOENT')),
    }
    const checks = macOSBlocks((path) => answers[path]!())
    expect(checks.opened('/h/Documents')).toBe(false)
    expect(await checks.blocks('/h/Documents')).toBe(false)
    expect(await checks.blocks('/h/Desktop')).toBe(true)
    expect(await checks.blocks('/h/Downloads')).toBe(false)
    expect(['/h/Documents', '/h/Desktop', '/h/Downloads'].map(checks.opened)).toEqual([true, false, false])
  })
})

describe('FolderGrants', () => {
  let root: string
  let home: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-grants-'))
    home = join(root, 'home')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('lets background work touch any folder outside a guarded one, and a guarded one only once granted', () => {
    const grants = new FolderGrants(openDb(join(root, 'orbit.db')), home)
    expect(grants.mayTouch('/tmp/app')).toBe(true)
    expect(grants.mayTouch(join(home, 'work/app'))).toBe(true)
    expect(grants.mayTouch(join(home, 'Documents/app'))).toBe(false)
    expect(grants.mayTouch(join(home, 'Documents'))).toBe(false)
    grants.grant(join(home, 'Documents/app'))
    expect(grants.mayTouch(join(home, 'Documents/other'))).toBe(true)
    expect(grants.mayTouch(join(home, 'Documents'))).toBe(true)
    // Each guarded folder is its own grant.
    expect(grants.mayTouch(join(home, 'Desktop/notes'))).toBe(false)
    expect(grants.allGranted()).toBe(false)
    expect(grants.heldBackRoots()).toEqual([join(home, 'Desktop'), join(home, 'Downloads')])
  })

  it('records a grant once, tells onGrant once, and records nothing for a folder outside a guarded one', () => {
    const db = openDb(join(root, 'orbit.db'))
    const onGrant = vi.fn()
    const grants = new FolderGrants(db, home, onGrant)
    grants.grant('/tmp/app')
    grants.grant(join(home, 'work/app'))
    expect(getSetting(db, FOLDER_GRANTS_KEY)).toBeNull()
    expect(onGrant).not.toHaveBeenCalled()
    grants.grant(join(home, 'Desktop/a'))
    grants.grant(join(home, 'Desktop/b'))
    expect(JSON.parse(getSetting(db, FOLDER_GRANTS_KEY)!)).toEqual(['~/Desktop'])
    expect(onGrant).toHaveBeenCalledTimes(1)
  })

  it('once every guarded folder is granted, it may touch anything without looking at the path', () => {
    const grants = new FolderGrants(openDb(join(root, 'orbit.db')), home)
    for (const name of ['Desktop', 'Documents', 'Downloads']) grants.grant(join(home, name))
    expect(grants.allGranted()).toBe(true)
    // A path no home holds would still be looked up; once all is granted it is not even read.
    const path = { toLowerCase: vi.fn(() => '') } as unknown as string
    expect(grants.mayTouch(path)).toBe(true)
    expect(path.toLowerCase).not.toHaveBeenCalled()
  })

  it('keeps its grants across launches on the same database', () => {
    const file = join(root, 'orbit.db')
    const first = new FolderGrants(openDb(file), home)
    first.grant(join(home, 'Documents/app'))
    first.grant(join(home, 'Downloads'))
    const next = new FolderGrants(openDb(file), home)
    expect(next.mayTouch(join(home, 'Documents/app'))).toBe(true)
    expect(next.mayTouch(join(home, 'Downloads/x'))).toBe(true)
    expect(next.mayTouch(join(home, 'Desktop/x'))).toBe(false)
  })
})
