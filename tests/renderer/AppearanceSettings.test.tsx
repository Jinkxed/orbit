import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { openSettingsSection } from './settingsPage'
import { applyAppearance, registerFileThemes } from '../../src/renderer/theme/core'

const root = document.documentElement
/** Opens the settings page when it is not showing, picks its Appearance section, and returns the Color select. */
const colorTrigger = async () => {
  const panel = await openSettingsSection('Appearance')
  return within(within(panel).getByRole('group', { name: 'Appearance' })).findByRole('button', { name: /^Color:/ })
}

// Each test starts from the default look and no theme files.
afterEach(() => {
  registerFileThemes({ themes: [], errors: [] })
  applyAppearance({})
})

describe('Color theme in the app', () => {
  it('lists the color themes under Appearance on the settings page, darks then lights, default first', async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    fireEvent.click(await colorTrigger())
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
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
    await waitFor(async () => {
      fireEvent.click(await colorTrigger())
      expect(screen.getAllByRole('option').length).toBe(18)
    })
    const labels = screen.getAllByRole('option').map((o) => o.textContent)
    expect(labels.slice(10, 13)).toEqual(['Solarized Dark', 'Ink', 'Light'])
    expect(labels.at(-1)).toBe('Paper')
  })

  it('picking an editor theme draws its colors and the matching text theme is offered by the same name', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<App bridge={bridge} />)
    fireEvent.click(await colorTrigger())
    fireEvent.click(screen.getByRole('option', { name: 'Dracula' }))
    await waitFor(() => expect(root.style.getPropertyValue('--cx-gray-900')).toBe('#282a36'))
    expect(root.style.colorScheme).toBe('dark')
    const text = within(screen.getByRole('group', { name: 'Appearance' })).getByRole('button', { name: /^Text:/ })
    fireEvent.click(text)
    fireEvent.click(screen.getByRole('option', { name: 'Dracula' }))
    await waitFor(async () => expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'dracula', text: 'dracula' }))
    expect(root.style.getPropertyValue('--text-syn-keyword')).toBe('light-dark(var(--fg-data-lilac-2), #ff79c6)')
  })

  it('picking a color theme saves it and restyles the whole app at once; default takes the overrides off', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<App bridge={bridge} />)
    fireEvent.click(await colorTrigger())
    fireEvent.click(screen.getByRole('option', { name: 'Light' }))
    await waitFor(async () => expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'light' }))
    await waitFor(() => expect(root.style.getPropertyValue('--bg-base')).toBe('#ffffff'))
    expect(root.style.colorScheme).toBe('light')
    expect(await colorTrigger()).toHaveAccessibleName('Color: Light')
    fireEvent.click(await colorTrigger())
    fireEvent.click(screen.getByRole('option', { name: 'Default dark' }))
    await waitFor(() => expect(root.style.getPropertyValue('--bg-base')).toBe(''))
    expect(root.style.colorScheme).toBe('dark')
  })

  it('the stored choice is drawn when the app starts again', async () => {
    render(<App bridge={createFixtureBridge({ settings: { appearance: '{"color":"slate"}' } })} />)
    await waitFor(() => expect(root.style.getPropertyValue('--cx-gray-900')).toBe('#1b1e24'))
    expect(await colorTrigger()).toHaveAccessibleName('Color: Slate')
  })

  it('a color theme from a theme file is offered and drawn like a built-in', async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"color":"paper"}' } })
    bridge.themes.list = async () => ({
      themes: [{ file: 'paper.json', def: { id: 'paper', label: 'Paper', level: 'color', kind: 'light', data: { '--bg-base': '#fbf8f1' } } }],
      errors: [],
    })
    render(<App bridge={bridge} />)
    await waitFor(() => expect(root.style.getPropertyValue('--bg-base')).toBe('#fbf8f1'))
    expect(await colorTrigger()).toHaveAccessibleName('Color: Paper')
    expect(root.style.colorScheme).toBe('light')
  })

  it("the Text picker offers only the text themes that show on the color theme's ground", async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"text":"github-light"}' } })
    render(<App bridge={bridge} />)
    const textTrigger = async () => {
      await colorTrigger()
      return within(screen.getByRole('group', { name: 'Appearance' })).getByRole('button', { name: /^Text:/ })
    }
    // Default dark: a light editor theme would draw Orbit's colors, so it is not offered, and the stored one shows as Orbit.
    expect(await textTrigger()).toHaveAccessibleName('Text: Orbit')
    fireEvent.click(await textTrigger())
    let names = screen.getAllByRole('option').map((o) => o.textContent)
    expect(names).toContain('GitHub Dark')
    expect(names).not.toContain('GitHub Light')
    expect(names.slice(0, 3)).toEqual(['Orbit', 'Paper', 'Dusk'])
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    // A light color theme: the light editor themes come in, the dark ones go, and the stored choice shows again.
    fireEvent.click(await colorTrigger())
    fireEvent.click(screen.getByRole('option', { name: 'Light' }))
    await waitFor(async () => expect(await textTrigger()).toHaveAccessibleName('Text: GitHub Light'))
    fireEvent.click(await textTrigger())
    names = screen.getAllByRole('option').map((o) => o.textContent)
    expect(names).toContain('Solarized Light')
    expect(names).not.toContain('GitHub Dark')
  })

  it('picking the default the Text picker shows replaces a stored choice hidden on this ground', async () => {
    const bridge = createFixtureBridge({ settings: { appearance: '{"text":"github-light"}' } })
    render(<App bridge={bridge} />)
    await colorTrigger()
    const text = () => within(screen.getByRole('group', { name: 'Appearance' })).getByRole('button', { name: /^Text:/ })
    expect(text()).toHaveAccessibleName('Text: Orbit')
    fireEvent.click(text())
    fireEvent.click(screen.getByRole('option', { name: 'Orbit' }))
    await waitFor(async () => expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ text: 'default' }))
  })

  it('a text theme file is offered on either ground, as it is drawn as written', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    bridge.themes.list = async () => ({
      themes: [{ file: 'ink.json', def: { id: 'ink', label: 'Ink', level: 'text', kind: 'light', data: { '--text-heading': '#123456' } } }],
      errors: [],
    })
    render(<App bridge={bridge} />)
    await colorTrigger()
    const text = within(screen.getByRole('group', { name: 'Appearance' })).getByRole('button', { name: /^Text:/ })
    fireEvent.click(text)
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toContain('Ink')
  })
})

describe('the Appearance preview', () => {
  it("shows a sent turn with its files, an agent's answer and the prompt box under the pickers, inert and unseen by assistive tech", async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    const panel = await openSettingsSection('Appearance')
    const preview = within(panel).getByRole('region', { name: 'Preview' })
    expect(within(preview).getByText('Can you tighten the pricing summary before Thursday?')).toBeTruthy()
    expect(within(preview).getByText('pricing.pdf')).toBeTruthy()
    expect(within(preview).getByRole('heading', { name: 'Pricing summary', hidden: true })).toBeTruthy()
    expect(within(preview).getByRole('textbox', { name: 'Message', hidden: true })).toHaveProperty('value', 'Draft the Thursday update from this thread')
    // The pickers come first, the preview after them.
    const group = within(panel).getByRole('group', { name: 'Appearance' })
    expect(group.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // A picture of the app: nothing in it takes focus or a click, and its Send is never taken for the composer's.
    const send = within(preview).getByRole('button', { name: 'Send', hidden: true })
    expect(send.closest('[inert]')?.getAttribute('aria-hidden')).toBe('true')
    expect(within(preview).queryByRole('button', { name: 'Send' })).toBeNull()
  })
})
