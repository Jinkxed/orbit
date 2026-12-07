import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { NOT_SUPPORTED, SUPPORTED, SupportedFeatures } from '../../src/renderer/SupportedFeatures'

/** The feature table's rows, header row first, each as its cells' text. */
function rows(): string[][] {
  render(<SupportedFeatures />)
  return within(screen.getByRole('table', { name: 'Supported features' }))
    .getAllByRole('row')
    .map((row) => [...row.querySelectorAll('th, td')].map((c) => c.textContent ?? ''))
}

describe('Supported features', () => {
  it('lists every feature with its Claude, ChatGPT and Gemini support under a Feature, Claude, ChatGPT, Gemini header', () => {
    const [header, ...body] = rows()
    expect(header).toEqual(['Feature', 'Claude', 'ChatGPT', 'Gemini'])
    expect(body).toEqual(SUPPORTED.map((f) => [f.name, f.support.claude, f.support.codex, f.support.gemini]))
  })

  // Pinned: what the Gemini provider does and does not do in v1, as verified on this branch.
  it('says what Gemini supports and what it does not', () => {
    const gemini = new Map(rows().map((r) => [r[0], r[3]]))
    expect(gemini.get('Start and resume sessions')).toBe('Yes')
    expect(gemini.get('Answer approvals and questions')).toBe('Approvals, Allow or Deny only')
    expect(gemini.get('! shell commands')).toBe('Yes')
    expect(gemini.get('Sessions from other apps on the board')).toBe('No')
    expect(gemini.get('Child sessions (fresh or fork)')).toBe('Yes')
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/fork/i)
    expect(gemini.get('Housekeeping (titles, update lines, decisions)')).toBe('Yes; connector lookups run on Claude')
    expect(gemini.get('Tasks')).toBe('Yes')
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/Tasks|housekeeping/)
  })

  // Pinned on purpose: Chad confirmed computer use works on both providers, and the table must keep saying so.
  it('computer use works with both Claude and ChatGPT', () => {
    expect(rows()).toContainEqual(['Computer use', 'Yes', 'Yes', 'No'])
  })

  // Pinned: PDFs attach on every provider; Claude reads them inline, the others from the saved path. Any other file
  // attaches too, read from its saved path everywhere.
  it('PDFs and files of any other type attach on every provider', () => {
    const table = rows()
    expect(table).toContainEqual(['PDF attachments', "Yes; only a path into another app's session", 'Yes; read from its saved path', 'Yes; read from its saved path'])
    expect(table).toContainEqual(['Other file attachments (any type)', 'Yes; read from its saved path', 'Yes; read from its saved path', 'Yes; read from its saved path'])
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/Attachments other/)
  })

  it('fast mode lists the Claude models that offer it, is Yes for ChatGPT, where every model does, and No for Gemini', () => {
    expect(rows()).toContainEqual(['Fast mode (in the model menu)', 'Opus 5.5, Fable 5.2 (Claude Code 2.1.321+)', 'Yes', 'No'])
  })

  // Pinned: slash commands and skills work on every provider (TOOL-29), anywhere in a message, and @ file mentions in
  // every composer (TOOL-85).
  it('slash commands are supported on every provider', () => {
    const shown = rows()
    expect(shown).toContainEqual(['Slash commands and skills from every provider', 'Yes', 'Yes', 'Yes'])
    expect(shown).toContainEqual(['Skills anywhere in a message, not just first', 'Yes', 'Yes', 'Not yet tried'])
    expect(shown).toContainEqual(['@ file mentions in the composer', 'Yes', 'Yes', 'Yes'])
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/@ mention/i)
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/slash/i)
  })

  // The keeper posts a notification when a turn needs approval while Orbit is closed (src/main/keeper/notify.ts).
  it('does not claim Orbit posts no notifications at all', () => {
    expect(NOT_SUPPORTED).not.toContain('Notifications')
    expect(NOT_SUPPORTED.find((item) => item.startsWith('Notifications'))).toMatch(/while Orbit is open.*Orbit closed, a Claude or Codex turn Orbit started/)
  })

  it("effort lists each provider's range, lowest to highest", () => {
    expect(rows()).toContainEqual(['Effort', 'Low to Max', 'Low to Ultra', 'Low to Extra high'])
  })

  it('lists what Orbit does not support under its own heading, and no longer an effort picker', () => {
    render(<SupportedFeatures />)
    expect(screen.getByRole('heading', { name: 'Not supported' })).toBeInTheDocument()
    const items = within(screen.getByRole('list', { name: 'Not supported' })).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual(NOT_SUPPORTED)
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/effort/i)
  })
})
