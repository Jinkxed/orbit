// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { firstLine, lastLine } from '../../src/shared/text'

describe('firstLine and lastLine', () => {
  it('give the first and last line with anything on it, trimmed', () => {
    const text = '\n   \n  Checking for updates...  \nfetching\n  Updated 1.0 -> 1.1 \n\n  '
    expect(firstLine(text)).toBe('Checking for updates...')
    expect(lastLine(text)).toBe('Updated 1.0 -> 1.1')
  })

  it('read a line redrawn with carriage returns as its last frame, as a terminal shows it', () => {
    const text = 'Checking...\rDownloading 10%\rDownloading 100%\rUpdated to 2.1.341\r   \n'
    expect(lastLine(text)).toBe('Updated to 2.1.341')
    expect(firstLine('\r\r  \n Spinning |\rSpinning /\rReady')).toBe('Ready')
  })

  it('are the same line when only one has text, and null when none has', () => {
    expect(firstLine('  only  ')).toBe('only')
    expect(lastLine('  only  ')).toBe('only')
    for (const empty of ['', '  ', '\n \n\t\n']) {
      expect(firstLine(empty)).toBeNull()
      expect(lastLine(empty)).toBeNull()
    }
  })
})
