import { describe, expect, it } from 'vitest'
import { inputPieces, TERMINAL_INPUT_MAX, withoutReplies, type TerminalInfo } from '../../src/shared/terminal'
import { terminalStatus } from '../../src/renderer/terminal/TerminalPanel'

const base: TerminalInfo = { id: 'x', key: 'k', kind: 'shell', running: false, exitCode: null, signal: null, error: null, closed: false, busy: false }

describe('terminalStatus', () => {
  it('says nothing while a terminal runs, or when there is none', () => {
    expect(terminalStatus(null)).toBeNull()
    expect(terminalStatus({ ...base, running: true })).toBeNull()
  })

  it('says why it failed first, then that Chad ended it, then how it exited', () => {
    expect(terminalStatus({ ...base, error: 'The folder /x does not exist', closed: true })).toBe('The folder /x does not exist')
    expect(terminalStatus({ ...base, closed: true, exitCode: 1 })).toBe('Ended')
    expect(terminalStatus({ ...base, signal: 9 })).toBe('Ended by signal 9')
    expect(terminalStatus({ ...base, exitCode: 2 })).toBe('Exited with code 2')
    expect(terminalStatus({ ...base, exitCode: 0 })).toBe('Exited')
  })
})

describe('inputPieces', () => {
  it('sends ordinary input whole', () => {
    expect(inputPieces('ls -la\r')).toEqual(['ls -la\r'])
  })

  it('splits a paste larger than main takes into ordered pieces, each within the bound', () => {
    const paste = 'a'.repeat(TERMINAL_INPUT_MAX * 2 + 5)
    const pieces = inputPieces(paste)
    expect(pieces.map((p) => p.length)).toEqual([TERMINAL_INPUT_MAX, TERMINAL_INPUT_MAX, 5])
    expect(pieces.join('')).toBe(paste)
  })

  it('never splits a character in two at a piece’s end', () => {
    const paste = `${'a'.repeat(TERMINAL_INPUT_MAX - 1)}😀b`
    const pieces = inputPieces(paste)
    expect(pieces[0]!.length).toBe(TERMINAL_INPUT_MAX - 1)
    expect(pieces[1]!.startsWith('😀')).toBe(true)
    expect(pieces.join('')).toBe(paste)
  })
})

describe('withoutReplies', () => {
  it('drops what xterm answers to queries and keeps what was typed, keys and arrows included', () => {
    const replies = '\x1b[12;40R\x1b[?1;2c\x1b[>0;276;0c\x1b[0n\x1b[?2004;2$y\x1b]11;rgb:1818/1818/1818\x07\x1b]10;rgb:ffff/ffff/ffff\x1b\\'
    expect(withoutReplies(`${replies}ls -la\r`)).toBe('ls -la\r')
    expect(withoutReplies('\x1b[A\x1b[D\x7f\x03')).toBe('\x1b[A\x1b[D\x7f\x03')
  })
})
