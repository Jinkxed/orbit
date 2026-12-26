import { fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { openSettingsSection } from './settingsPage'
import { applyAppearance, registerFileThemes } from '../../src/renderer/theme/core'

const root = document.documentElement
/** Opens the settings page when it is not showing, picks its Appearance section, and returns a level's theme list. */
type Level = 'Color' | 'Text' | 'Icons' | 'Conversation style'
const themeList = async (level: Level) => {
  const panel = await openSettingsSection('Appearance')
  return within(within(panel).getByRole('group', { name: 'Appearance' })).findByRole('radiogroup', { name: level })
}
/** A level's themes as its list shows them. */
const names = async (level: Level) => within(await themeList(level)).getAllByRole('radio').map((r) => r.textContent)
/** The theme a level's list shows as chosen. */
const chosen = async (level: Level) => within(await themeList(level)).getByRole('radio', { checked: true }).textContent
const pick = async (level: Level, name: string) => fireEvent.click(within(await themeList(level)).getByRole('radio', { name }))
const stored = async (bridge: ReturnType<typeof createFixtureBridge>) => JSON.parse((await bridge.settings.get('appearance'))!)

// Each test starts from the default look and no theme files.
afterEach(() => {
  registerFileThemes({ themes: [], errors: [] })
  applyAppearance({})
})

describe('Color theme in the app', () => {
  it('lists the color themes under Appearance on the settings page, darks then lights, default first and chosen', async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    expect(await names('Color')).toEqual([
      'Default dark',
      'Slate',
      'Cursor Dark',
      'GitHub Dark',
      'One Dark Pro',
      'Dracula',
      'Night Owl',
      'Tokyo Night',
      'Catppuccin Mocha',
      'Nord',
      'Solarized Dark',
      'Light',
      'Ayu Light',
      'Catppuccin Latte',
      'Atom One Light',
      'Solarized Light',
    ])
    expect(await chosen('Color')).toBe('Default dark')
  })

  it('a theme file joins its own group: a dark one after the built-in darks, a light one after the lights', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    bridge.themes.list = async () => ({
      themes: [
        { file: 'paper.json', def: { id: 'paper', label: 'Paper', level: 'color', kind: 'light', data: {} } },
        { file: 'ink.json', def: { id: 'ink', label: 'Ink', level: 'color', kind: 'dark', data: {} } },
      ],
      errors: [],
    })
    render(<App bridge={bridge} />)
    await waitFor(async () => expect((await names('Color')).length).toBe(18))
    const labels = await names('Color')
    expect(labels.slice(10, 13)).toEqual(['Solarized Dark', 'Ink', 'Light'])
    expect(labels.at(-1)).toBe('Paper')
  })

  it('picking an editor theme draws its colors and the matching text theme is offered by the same name', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<App bridge={bridge} />)
    await pick('Color', 'Dracula')
    await waitFor(() => expect(root.style.getPropertyValue('--cx-gray-900')).toBe('#282a36'))
    expect(root.style.colorScheme).toBe('dark')
    await pick('Text', 'Dracula')
    await waitFor(async () => expect(await stored(bridge)).toEqual({ color: 'dracula', text: 'dracula' }))
    expect(root.style.getPropertyValue('--text-syn-keyword')).toBe('light-dark(var(--fg-data-lilac-2), #ff79c6)')
  })

  it('picking a color theme saves it and restyles the whole app at once; default takes the overrides off', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<App bridge={bridge} />)
    await pick('Color', 'Light')
    await waitFor(async () => expect(await stored(bridge)).toEqual({ color: 'light' }))
    await waitFor(() => expect(root.style.getPropertyValue('--bg-base')).toBe('#ffffff'))
    expect(root.style.colorScheme).toBe('light')
    expect(await chosen('Color')).toBe('Light')
    await pick('Color', 'Default dark')
    await waitFor(() => expect(root.style.getPropertyValue('--bg-base')).toBe(''))
    expect(root.style.colorScheme).toBe('dark')
  })

  it('the arrow keys step through a list, each step drawn and saved, so themes can be flipped through', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<App bridge={bridge} />)
    const list = await themeList('Color')
    // The list's one tab stop is its chosen row; the arrows move on from the row that has focus.
    const start = within(list).getByRole('radio', { name: 'Default dark' })
    expect(start.tabIndex).toBe(0)
    start.focus()
    fireEvent.keyDown(start, { key: 'ArrowDown' })
    await waitFor(async () => expect(await stored(bridge)).toEqual({ color: 'slate' }))
    await waitFor(() => expect(root.style.getPropertyValue('--cx-gray-900')).toBe('#1b1e24'))
    expect(await chosen('Color')).toBe('Slate')
    expect(document.activeElement?.textContent).toBe('Slate')
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    await waitFor(async () => expect(await stored(bridge)).toEqual({ color: 'cursor-dark' }))
    expect(await chosen('Color')).toBe('Cursor Dark')
  })

  it('a pick that cannot be saved snaps back and says why above the lists, out of their scroll', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    bridge.settings.set = async () => {
      throw new Error('disk full')
    }
    render(<App bridge={bridge} />)
    await pick('Color', 'Solarized Light')
    const panel = await openSettingsSection('Appearance')
    const alert = await within(panel).findByRole('alert')
    expect(alert).toHaveTextContent('Not saved: disk full')
    await waitFor(async () => expect(await chosen('Color')).toBe('Default dark'))
    // Not inside the lists' pane, which scrolls on its own: the reason shows wherever the list was scrolled to.
    expect(within(panel).getByRole('group', { name: 'Appearance' }).contains(alert)).toBe(false)
  })

  it('the stored choice is drawn when the app starts again', async () => {
    render(<App bridge={createFixtureBridge({ settings: { appearance: '{"color":"slate"}' } })} />)
    await waitFor(() => expect(root.style.getPropertyValue('--cx-gray-900')).toBe('#1b1e24'))
    expect(await chosen('Color')).toBe('Slate')
  })

  it('a color theme from a theme file is offered and drawn like a built-in', async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"color":"paper"}' } })
    bridge.themes.list = async () => ({
      themes: [{ file: 'paper.json', def: { id: 'paper', label: 'Paper', level: 'color', kind: 'light', data: { '--bg-base': '#fbf8f1' } } }],
      errors: [],
    })
    render(<App bridge={bridge} />)
    await waitFor(() => expect(root.style.getPropertyValue('--bg-base')).toBe('#fbf8f1'))
    expect(await chosen('Color')).toBe('Paper')
    expect(root.style.colorScheme).toBe('light')
  })

  it("the Text list offers only the text themes that show on the color theme's ground", async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"text":"github-light"}' } })
    render(<App bridge={bridge} />)
    // Default dark: a light editor theme would draw Orbit's colors, so it is not offered, and the stored one shows as Orbit.
    expect(await chosen('Text')).toBe('Orbit')
    let text = await names('Text')
    expect(text).toContain('GitHub Dark')
    expect(text).not.toContain('GitHub Light')
    expect(text.slice(0, 3)).toEqual(['Orbit', 'Paper', 'Dusk'])
    // A light color theme: the light editor themes come in, the dark ones go, and the stored choice shows again.
    await pick('Color', 'Light')
    await waitFor(async () => expect(await chosen('Text')).toBe('GitHub Light'))
    text = await names('Text')
    expect(text).toContain('Solarized Light')
    expect(text).not.toContain('GitHub Dark')
  })

  it('picking the default the Text list shows replaces a stored choice hidden on this ground', async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"text":"github-light"}' } })
    render(<App bridge={bridge} />)
    expect(await chosen('Text')).toBe('Orbit')
    await pick('Text', 'Orbit')
    await waitFor(async () => expect(await stored(bridge)).toEqual({ text: 'default' }))
  })

  it('a text theme file is offered on either ground, as it is drawn as written', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    bridge.themes.list = async () => ({
      themes: [{ file: 'ink.json', def: { id: 'ink', label: 'Ink', level: 'text', kind: 'light', data: { '--text-heading': '#123456' } } }],
      errors: [],
    })
    render(<App bridge={bridge} />)
    await waitFor(async () => expect(await names('Text')).toContain('Ink'))
  })
})

describe('the Appearance preview', () => {
  it("shows a sent turn with its files, an agent's answer and the prompt box beside the lists, inert and unseen by assistive tech", async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    const panel = await openSettingsSection('Appearance')
    const preview = within(panel).getByRole('region', { name: 'Preview' })
    expect(within(preview).getByText('Can you tighten the pricing summary before Thursday?')).toBeTruthy()
    expect(within(preview).getByText('pricing.pdf')).toBeTruthy()
    expect(within(preview).getByRole('heading', { name: 'Pricing summary', hidden: true })).toBeTruthy()
    expect(within(preview).getByRole('textbox', { name: 'Message', hidden: true })).toHaveProperty('value', 'Draft the Thursday update from this thread')
    // The lists come first, the preview after them.
    const group = within(panel).getByRole('group', { name: 'Appearance' })
    expect(group.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // A picture of the app: nothing in it takes focus or a click, and its Send is never taken for the composer's.
    const send = within(preview).getByRole('button', { name: 'Send', hidden: true })
    expect(send.closest('[inert]')?.getAttribute('aria-hidden')).toBe('true')
    expect(within(preview).queryByRole('button', { name: 'Send' })).toBeNull()
  })

  it("shows the recent fill and active title bands under their board headings", async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    const preview = within(await openSettingsSection('Appearance')).getByRole('region', { name: 'Preview' })
    const heads = within(preview).getAllByRole('heading', { level: 2, hidden: true }).map((h) => h.textContent)
    expect(heads).toEqual(expect.arrayContaining(['Previous work', 'Recent · Idle', 'Working', 'Needs you']))
    const card = (title: string) => within(preview).getByRole('listitem', { name: title, hidden: true })
    const cards = {
      previous: card('Seat limit audit'),
      recent: card('Finance review notes'),
      working: card('Q4 plan numbers'),
      needs_you: card('Pricing page copy'),
    }
    expect(cards.previous.style.getPropertyValue('--card-status')).toBe('var(--status-previous)')
    expect(cards.recent.style.getPropertyValue('--card-status')).toBe('var(--status-recent)')
    expect(cards.working.style.getPropertyValue('--card-status')).toBe('var(--status-working)')
    expect(cards.needs_you.style.getPropertyValue('--card-status')).toBe('var(--status-needs-you)')
    expect(cards.recent.className).toMatch(/unread/)
    expect(cards.recent.className).not.toMatch(/fresh/)
    expect(cards.recent.style.getPropertyValue('--unread-fill')).toBe('15%')
    for (const c of [cards.working, cards.needs_you]) expect(c.className).toMatch(/fresh/)
    expect(cards.previous.className).not.toMatch(/fresh/)
    expect(within(cards.needs_you).getByText('Approval')).toBeTruthy()
    // Working times its turn, its step read after the time (and shown on hover), as the board's card does.
    expect(within(cards.working).getByText(/^Working 1m 1\ds$/)).toBeTruthy()
    expect(cards.working).toHaveTextContent(/Working 1m 1\ds, Checking the tier totals/)
    // Inert like the rest: its cards' actions are never the board's.
    expect(cards.working.closest('[inert]')?.getAttribute('aria-hidden')).toBe('true')
    expect(within(preview).queryByRole('button', { name: /^Mark .* done$/ })).toBeNull()
  })
})

describe('Appearance without leaving the current view', () => {
  it.each(['top', 'left'])('changes styles and colors from the icon in %s navigation', async layout => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': layout, appearance: '{"color":"slate","text":"paper","icon":"colored"}' } })
    const view = render(<App bridge={bridge} />)
    if (layout === 'left') await view.findByRole('navigation', { name: 'Main navigation' })
    await waitFor(() => expect(root.style.getPropertyValue('--cx-gray-900')).toBe('#1b1e24'))
    const trigger = await view.findByRole('button', { name: 'Appearance' })
    expect(trigger.textContent).toBe('')
    expect(!!trigger.closest('nav')).toBe(layout === 'left')
    const reads = vi.spyOn(bridge.settings, 'get')
    fireEvent.click(trigger)
    expect(reads).not.toHaveBeenCalledWith('appearance')
    const picker = within(view.getByRole('group', { name: 'Quick appearance' }))
    expect(picker.getAllByRole('combobox')).toHaveLength(3)
    expect(picker.queryByText('Icons')).toBeNull()
    const timestamps = picker.getByRole('checkbox', { name: 'Show timestamps' })
    expect(timestamps).toBeChecked()
    const style = picker.getByRole('combobox', { name: 'Conversation style' })
    expect(style).toHaveValue('chat')
    expect(within(style).getAllByRole('option').map(option => option.textContent)).toEqual(['Chat', 'Shell', 'Trace'])
    const writes = vi.spyOn(root.style, 'setProperty')
    fireEvent.change(style, { target: { value: 'shell' } })
    await waitFor(() => expect(root.dataset.conversation).toBe('shell'))
    fireEvent.click(timestamps)
    await waitFor(() => expect(root.dataset.timestamps).toBe('off'))
    expect(writes).not.toHaveBeenCalled()
    writes.mockRestore()
    fireEvent.change(picker.getByRole('combobox', { name: 'Color' }), { target: { value: 'light' } })
    await waitFor(() => expect(root.style.colorScheme).toBe('light'))
    expect(await stored(bridge)).toEqual({ color: 'light', text: 'paper', icon: 'colored', conversation: 'shell', timestamps: 'off' })
    fireEvent.keyDown(style, { key: 'Escape' })
    expect(view.queryByRole('group', { name: 'Quick appearance' })).toBeNull()
    expect(trigger).toHaveFocus()
    expect(view.queryByRole('tablist', { name: 'Settings sections' })).toBeNull()
    view.unmount()
    applyAppearance({})
    const reopened = createFixtureBridge({ settings: { appearance: JSON.stringify(await stored(bridge)) } })
    render(<App bridge={reopened} />)
    await waitFor(() => expect(root.dataset.conversation).toBe('shell'))
    expect(await chosen('Conversation style')).toBe('Shell')
    expect(await chosen('Icons')).toBe('Colored')
    const toggle = within(await openSettingsSection('Appearance')).getByRole('checkbox', { name: 'Show timestamps' })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(root.dataset.timestamps).toBe('on'))
    expect((await stored(reopened)).timestamps).toBe('on')
  })

  it('lets the palette replace a hidden text choice with the default it displays', async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"color":"light","text":"dracula"}' } })
    const view = render(<App bridge={bridge} />)
    await waitFor(() => expect(root.style.colorScheme).toBe('light'))
    fireEvent.click(view.getByRole('button', { name: 'Appearance' }))
    const text = view.getByRole('combobox', { name: 'Text' })
    expect(text).toHaveDisplayValue('Orbit')
    expect(text).not.toHaveValue('default')
    fireEvent.change(text, { target: { value: 'default' } })
    await waitFor(async () => expect(await stored(bridge)).toEqual({ color: 'light', text: 'default' }))
  })

  it('honors a switch back to the saved color before the first write completes', async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"color":"light"}' } })
    const view = render(<App bridge={bridge} />)
    const panel = await openSettingsSection('Appearance')
    await waitFor(() => expect(root.style.colorScheme).toBe('light'))
    const save = vi.spyOn(bridge.settings, 'set')
    fireEvent.click(within(panel).getByRole('radio', { name: 'Slate' }))
    fireEvent.click(view.getByRole('button', { name: 'Appearance' }))
    const color = within(view.getByRole('group', { name: 'Quick appearance' })).getByRole('combobox', { name: 'Color' })
    expect(color).toHaveValue('slate')
    fireEvent.click(within(panel).getByRole('radio', { name: 'Light' }))
    expect(color).toHaveValue('light')
    await waitFor(() => expect(save).toHaveBeenCalledWith('appearance', '{"color":"light"}'))
    expect(await stored(bridge)).toEqual({ color: 'light' })
  })

  it('keeps a color pick still being saved when another picker changes the conversation', async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"text":"paper"}' } })
    const view = render(<App bridge={bridge} />)
    const panel = await openSettingsSection('Appearance')
    await waitFor(() => expect(within(panel).getByRole('radio', { name: 'Paper' })).toBeChecked())
    const set = bridge.settings.set
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    bridge.settings.set = async (key, value) => {
      if (key === 'appearance' && value?.includes('slate')) await pending
      return set(key, value)
    }
    fireEvent.click(within(panel).getByRole('radio', { name: 'Slate' }))
    fireEvent.click(view.getByRole('button', { name: 'Appearance' }))
    const palette = within(view.getByRole('group', { name: 'Quick appearance' }))
    fireEvent.change(palette.getByRole('combobox', { name: 'Conversation style' }), { target: { value: 'trace' } })
    release()
    await waitFor(() => expect(root.dataset.conversation).toBe('trace'))
    expect(await stored(bridge)).toEqual({ color: 'slate', conversation: 'trace', text: 'paper' })
  })

  it('keeps the open settings page in sync with the palette without overwriting the new style', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    const view = render(<App bridge={bridge} />)
    const panel = await openSettingsSection('Appearance')
    fireEvent.click(view.getByRole('button', { name: 'Appearance' }))
    const palette = view.getByRole('group', { name: 'Quick appearance' })
    fireEvent.change(within(palette).getByRole('combobox', { name: 'Conversation style' }), { target: { value: 'trace' } })
    await waitFor(() => expect(within(panel).getByRole('radio', { name: 'Trace' })).toBeChecked())
    fireEvent.pointerDown(panel)
    fireEvent.click(within(panel).getByRole('radio', { name: 'Paper' }))
    await waitFor(async () => expect(await stored(bridge)).toEqual({ color: 'default', conversation: 'trace', text: 'paper' }))
  })
})
