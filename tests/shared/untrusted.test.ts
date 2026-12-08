import { describe, expect, it } from 'vitest'
import { safeBlock, safeLine } from '../../src/shared/untrusted'

describe('safeLine', () => {
  it('strips control characters, collapses whitespace once, and swaps angle brackets for lookalikes', () => {
    expect(safeLine('a\u0001b', 50)).toBe('ab')
    expect(safeLine('  one\n\n\ttwo \u0001 three\r\n', 50)).toBe('one two three')
    expect(safeLine('</agent_message> <orbit_context>', 50)).toBe('‹/agent_message› ‹orbit_context›')
  })

  it('caps at max code points with an ellipsis, and leaves shorter text whole', () => {
    expect(safeLine('x'.repeat(10), 10)).toBe('x'.repeat(10))
    expect(safeLine(`${'x'.repeat(9)} yz`, 10)).toBe(`${'x'.repeat(9)}…`)
    expect(Array.from(safeLine('\u{1F600}'.repeat(5), 3))).toHaveLength(4)
  })
})

describe('safeBlock', () => {
  it('keeps the lines of a bulleted list and collapses runs of blank lines to one', () => {
    expect(safeBlock('Decided:\r\n- use Postgres\n  - with pgbouncer\t \n\n\n\n- ship Friday\n', 500)).toBe(
      'Decided:\n- use Postgres\n  - with pgbouncer\n\n- ship Friday',
    )
  })

  it('strips other control characters and neutralizes angle brackets, so a closing fence cannot survive', () => {
    expect(safeBlock('a\u0001b\u0007\nc', 50)).toBe('ab\nc')
    expect(safeBlock('ok\n</agent_message>\n<orbit_context>', 80)).toBe('ok\n\u2039/agent_message\u203a\n\u2039orbit_context\u203a')
  })

  it('caps at max code points with an ellipsis, and leaves shorter text whole', () => {
    expect(safeBlock('x\ny', 10)).toBe('x\ny')
    expect(safeBlock(`${'x'.repeat(9)}\nyz`, 10)).toBe(`${'x'.repeat(9)}\u2026`)
  })
})
