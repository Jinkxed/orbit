import { describe, expect, it } from 'vitest'
import { folderName, folderSummary } from '../../src/renderer/board/folders'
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

describe('folderSummary', () => {
  it('is the folder name with +N for the extra folders, and every folder in the title', () => {
    expect(folderSummary('~/orbit', ['~/section'])).toEqual({ label: 'orbit +1', title: '~/orbit\n~/section' })
    expect(folderSummary('~/orbit', ['~/section', '~/profai'])).toEqual({ label: 'orbit +2', title: '~/orbit\n~/section\n~/profai' })
  })

  it('is the plain name and path without extras', () => {
    expect(folderSummary('~/orbit', [])).toEqual({ label: 'orbit', title: '~/orbit' })
  })
})
