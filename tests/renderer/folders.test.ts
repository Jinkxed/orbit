import { describe, expect, it } from 'vitest'
import { folderName } from '../../src/renderer/board/folders'
import { isScratchName, SCRATCH } from '../../src/shared/thread'

describe('folderName', () => {
  it('reads Scratch for SCRATCH and for a scratch folder', () => {
    expect(folderName(SCRATCH)).toBe('Scratch')
    expect(folderName('/x/scratch-2026-12-04-a1b2c3')).toBe('Scratch')
    expect(folderName('/x/scratch-2026-12-04-a1b2c3/')).toBe('Scratch')
  })

  it('is the last name otherwise, including names that only look like scratch', () => {
    expect(folderName('/Users/me/work/vale')).toBe('vale')
    expect(folderName('/Users/me/work/vale/')).toBe('vale')
    expect(folderName('/Users/me/scratch')).toBe('scratch')
    expect(folderName('/x/scratch-2026-12-04-A1B2C3')).toBe('scratch-2026-12-04-A1B2C3')
    expect(folderName('/x/scratch-2026-12-04-a1b2c')).toBe('scratch-2026-12-04-a1b2c')
    expect(folderName('/x/scratch-2026-12-04-a1b2c3-copy')).toBe('scratch-2026-12-04-a1b2c3-copy')
    expect(folderName('~')).toBe('~')
  })
})

describe('isScratchName', () => {
  it('matches only scratch-<date>-<six hex digits>', () => {
    expect(isScratchName('scratch-2026-12-04-a1b2c3')).toBe(true)
    expect(isScratchName('scratch-2026-12-04-zzzzzz')).toBe(false)
    expect(isScratchName('scratch')).toBe(false)
    expect(isScratchName('my-scratch-2026-12-04-a1b2c3')).toBe(false)
  })
})
