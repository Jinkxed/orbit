// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { isInside } from '../../src/main/paths'

describe('isInside', () => {
  it('holds for the root itself and anything below it', () => {
    expect(isInside('/a/dst', '/a/dst')).toBe(true)
    expect(isInside('/a/dst', '/a/dst/b')).toBe(true)
    expect(isInside('/a/dst', '/a/dst/b/c.txt')).toBe(true)
    expect(isInside('/a/dst', '/a/dst/..b')).toBe(true)
  })

  it('treats a trailing separator on either side as the same folder', () => {
    expect(isInside('/a/dst/', '/a/dst')).toBe(true)
    expect(isInside('/a/dst/', '/a/dst/b')).toBe(true)
    expect(isInside('/a/dst', '/a/dst/')).toBe(true)
  })

  it('rejects a sibling that only shares a prefix', () => {
    expect(isInside('/a/dst', '/a/dst-other')).toBe(false)
    expect(isInside('/a/dst', '/a/dst-other/b')).toBe(false)
    expect(isInside('/a/dst', '/a/ds')).toBe(false)
  })

  it('rejects the parent and a path that climbs out with ..', () => {
    expect(isInside('/a/dst', '/a')).toBe(false)
    expect(isInside('/a/dst', '/a/dst/..')).toBe(false)
    expect(isInside('/a/dst', '/a/dst/../other')).toBe(false)
    expect(isInside('/a/dst', '/a/dst/b/../../x')).toBe(false)
  })

  it('takes everything under the filesystem root /', () => {
    expect(isInside('/', '/')).toBe(true)
    expect(isInside('/', '/a')).toBe(true)
    expect(isInside('/', '/a/b')).toBe(true)
  })
})
