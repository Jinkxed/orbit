import { describe, expect, it } from 'vitest'
import { FOLDER_CHECK_MS, macOSBlocks } from '../../src/main/folderGrant'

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
