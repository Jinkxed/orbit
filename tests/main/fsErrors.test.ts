// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { exists, isMissing, isUnreadable } from '../../src/main/fsErrors'

const err = (code: string) => Object.assign(new Error(code), { code })

describe('fsErrors', () => {
  it('tells a missing path from an unreadable one', () => {
    for (const code of ['ENOENT', 'ENOTDIR']) expect([isMissing(err(code)), isUnreadable(err(code))]).toEqual([true, false])
    for (const code of ['EACCES', 'EPERM', 'EISDIR']) expect([isMissing(err(code)), isUnreadable(err(code))]).toEqual([false, true])
    expect([isMissing(err('EIO')), isUnreadable(err('EIO'))]).toEqual([false, false])
    expect(isUnreadable(null)).toBe(false)
  })

  it('exists: true for a file, false for a missing path or one under a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-exists-'))
    writeFileSync(join(dir, 'f'), 'x')
    expect(await exists(join(dir, 'f'))).toBe(true)
    expect(await exists(dir)).toBe(true)
    expect(await exists(join(dir, 'missing'))).toBe(false)
    expect(await exists(join(dir, 'f', 'under'))).toBe(false)
  })

  it('exists: a path it may not look at throws (EACCES), never reads as missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-exists-'))
    const locked = join(dir, 'locked')
    mkdirSync(locked)
    writeFileSync(join(locked, 'f'), 'x')
    chmodSync(locked, 0o000)
    try {
      await expect(exists(join(locked, 'f'))).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      chmodSync(locked, 0o755)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
