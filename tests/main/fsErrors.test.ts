// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { isMissing, isUnreadable } from '../../src/main/fsErrors'

const err = (code: string) => Object.assign(new Error(code), { code })

describe('fsErrors', () => {
  it('tells a missing path from an unreadable one', () => {
    for (const code of ['ENOENT', 'ENOTDIR']) expect([isMissing(err(code)), isUnreadable(err(code))]).toEqual([true, false])
    for (const code of ['EACCES', 'EPERM', 'EISDIR']) expect([isMissing(err(code)), isUnreadable(err(code))]).toEqual([false, true])
    expect([isMissing(err('EIO')), isUnreadable(err('EIO'))]).toEqual([false, false])
    expect(isUnreadable(null)).toBe(false)
  })
})
