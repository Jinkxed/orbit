import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppearanceSettings } from '../../src/renderer/settings/AppearanceSettings'
import { registerLevels } from '../../src/renderer/theme/levels'
import { TEXT_THEMES } from '../../src/renderer/theme/text'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { activeTheme, applyAppearance, applyVars, registerFileThemes, registerLevel, registerThemes, themesFor, unregisterLevel, useTheme } from '../../src/renderer/theme/core'
import * as themeCore from '../../src/renderer/theme/core'
import { loadThemes, useAppliedThemes } from '../../src/renderer/theme/core/appearance'
import type { ThemeDef, ThemeFiles, ThemeLevel } from '../../src/shared/themes'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import { parse } from './contrast'
import { deferred } from '../deferred'

/**
 * A stand-in level on the 'text' slot: applies its vars, like the real color and text levels. The real text themes stay
 * registered (tests/setup.ts), so they list first.
 */
type Vars = Record<string, string>
const plain: ThemeDef<Vars> = { id: 'plain', label: 'Plain', level: 'text', kind: 'dark', data: { '--text-heading': 'white' } }
const ink: ThemeDef<Vars> = { id: 'ink', label: 'Ink', level: 'text', kind: 'dark', data: { '--text-heading': 'gold', '--text-link': 'skyblue' } }
const root = document.documentElement
const heading = () => root.style.getPropertyValue('--text-heading')
const builtInText = TEXT_THEMES.map((t) => t.label)

beforeEach(() => {
  registerLevel<Vars>({ level: 'text', label: 'Text', defaultId: 'plain', apply: (def) => applyVars('text', def.data) })
  registerThemes([plain, ink])
  registerFileThemes({ themes: [], errors: [] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  applyAppearance({})
  vi.restoreAllMocks()
})

describe('theme core', () => {
  it('applies the chosen theme per level; a level the Appearance does not name draws its default', () => {
    applyAppearance({ text: 'ink' })
    expect(heading()).toBe('gold')
    expect(activeTheme('text')?.id).toBe('ink')
    applyAppearance({})
    expect(heading()).toBe('white')
    // ink's own var came off with it.
    expect(root.style.getPropertyValue('--text-link')).toBe('')
  })

  it('only notifies the conversation subscribers on a style change', () => {
    applyAppearance({})
    const seen = vi.fn()
    const unsubscribe = (['conversation', 'color', 'text', 'icon'] as const).map(level =>
      themeCore.onThemeChange(level, () => seen(level)))
    try {
      applyAppearance({ conversation: 'trace' }, true)
      expect(seen.mock.calls).toEqual([['conversation']])
      applyAppearance({ color: 'slate', conversation: 'trace' }, true)
      expect(seen.mock.calls).toEqual([['conversation'], ['color']])
    } finally {
      unsubscribe.forEach(stop => stop())
    }
  })

  it('draws the default for an unknown id, and logs it', () => {
    applyAppearance({ text: 'retired' })
    expect(activeTheme('text')?.id).toBe('plain')
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('no text theme "retired"'))
  })

  it('a level that cannot apply is logged and leaves the other levels drawn', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    registerLevel({ level: 'color', label: 'Color', defaultId: 'missing', apply: () => {} })
    registerLevel({ level: 'icon', label: 'Icons', defaultId: 'plain', apply: () => {} })
    try {
      applyAppearance({ text: 'ink' })
      expect(heading()).toBe('gold')
      expect(console.error).toHaveBeenCalledWith('[themes] color theme not applied:', expect.any(Error))
    } finally {
      unregisterLevel('color')
      unregisterLevel('icon')
      // Back to the levels the app registers.
      registerLevels()
    }
  })

  it('applyVars replaces only its own scope', () => {
    applyVars('a', { '--a-one': '1', '--a-two': '2' })
    applyVars('b', { '--b-one': '1' })
    applyVars('a', { '--a-one': '3' })
    expect([root.style.getPropertyValue('--a-one'), root.style.getPropertyValue('--a-two'), root.style.getPropertyValue('--b-one')]).toEqual(['3', '', '1'])
    applyVars('a', {})
    applyVars('b', {})
  })

  it('registers file themes beside the built-ins, rejecting an id clash by file name', () => {
    const files: ThemeFiles = {
      themes: [
        { file: 'mine.json', def: { id: 'sepia', label: 'Sepia', level: 'text', kind: 'light', data: { '--text-heading': 'black' } } },
        { file: 'clash.json', def: { id: 'ink', label: 'My ink', level: 'text', data: {} } },
        { file: 'twice.json', def: { id: 'sepia', label: 'Sepia again', level: 'text', data: {} } },
      ],
      errors: [{ file: 'broken.json', message: 'not valid JSON', levels: [] }],
    }
    registerFileThemes(files)
    expect(themesFor('text').map((t) => t.label)).toEqual([...builtInText, 'Plain', 'Ink', 'Sepia'])
    applyAppearance({ text: 'sepia' })
    expect(heading()).toBe('black')
    // The built-in ink was not overridden by the file's.
    applyAppearance({ text: 'ink' })
    expect(heading()).toBe('gold')
  })

  it('useTheme follows the active theme', () => {
    const { result } = renderHook(() => useTheme<Vars>('text'))
    act(() => applyAppearance({ text: 'ink' }))
    expect(result.current?.data['--text-link']).toBe('skyblue')
    act(() => applyAppearance({}))
    expect(result.current?.id).toBe('plain')
  })
})

/** A bridge whose theme files and change events the test drives. */
function harness(seed: { settings?: Record<string, string>; files?: ThemeFiles; only?: ThemeLevel } = {}) {
  const fixture = createFixtureBridge({ settings: seed.settings ?? {} })
  let files = seed.files ?? { themes: [], errors: [] }
  const listeners = new Set<(e: ChangeEvent) => void>()
  const emit = (e: ChangeEvent) => listeners.forEach((l) => l(e))
  const grounds: unknown[] = []
  const bridge: Pick<OrbitBridge, 'settings' | 'themes' | 'onChange'> = {
    settings: {
      get: fixture.settings.get,
      set: async (key, value) => {
        await fixture.settings.set(key, value)
        emit({ kind: 'settings', key })
      },
    },
    themes: { list: async () => files, setGround: async (g) => void grounds.push(g) },
    onChange: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
  }
  function Panel() {
    useAppliedThemes(bridge)
    return <AppearanceSettings settings={bridge.settings} only={seed.only} />
  }
  return {
    bridge,
    grounds,
    render: () => render(<Panel />),
    editFiles: (next: ThemeFiles) => {
      files = next
      emit({ kind: 'themes' })
    },
  }
}
const textList = () => within(screen.getByRole('group', { name: 'Appearance' })).getByRole('radiogroup', { name: 'Text' })
/** The text theme the Text list shows as chosen. */
const textChosen = () => within(textList()).getByRole('radio', { checked: true }).textContent

describe('Appearance section', () => {
  it('shows a list per registered level; a pick saves the choice and restyles live, keeping other levels', async () => {
    const h = harness({ settings: { appearance: '{"icon":"seti"}' } })
    h.render()
    await waitFor(() => expect(textChosen()).toBe('Plain'))
    // The default color theme is dark: the built-in text themes made for a light ground are not offered.
    const onDark = TEXT_THEMES.filter((t) => t.kind !== 'light').map((t) => t.label)
    expect(within(textList()).getAllByRole('radio').map((o) => o.textContent)).toEqual([...onDark, 'Plain', 'Ink'])
    fireEvent.click(within(textList()).getByRole('radio', { name: 'Ink' }))
    await waitFor(() => expect(heading()).toBe('gold'))
    expect(JSON.parse((await h.bridge.settings.get('appearance'))!)).toEqual({ icon: 'seti', text: 'ink' })
    expect(textChosen()).toBe('Ink')
  })

  it('applies the stored choice on mount, as after a restart', async () => {
    harness({ settings: { appearance: '{"text":"ink"}' } }).render()
    await waitFor(() => expect(heading()).toBe('gold'))
    expect(textChosen()).toBe('Ink')
  })

  it('lists each rejected theme file by name, and a live edit of a file updates the list and the theme in use', async () => {
    const sepia = (heading: string): ThemeFiles['themes'][number] => ({ file: 'sepia.json', def: { id: 'sepia', label: 'Sepia', level: 'text', data: { '--text-heading': heading } } })
    const h = harness({
      settings: { appearance: '{"text":"sepia"}' },
      files: { themes: [sepia('black'), { file: 'clash.json', def: { ...ink, label: 'Fake ink' } }], errors: [{ file: 'broken.json', message: 'not valid JSON (x)', levels: [] }] },
    })
    h.render()
    await waitFor(() => expect(heading()).toBe('black'))
    const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent)
    expect(alerts()).toEqual(['Theme file broken.json: not valid JSON (x)', 'Theme file clash.json: "ink" is a built-in text theme; pick another id'])
    act(() => h.editFiles({ themes: [sepia('navy')], errors: [] }))
    await waitFor(() => expect(heading()).toBe('navy'))
    expect(alerts()).toEqual([])
    // The file goes away: its theme is gone and the default is drawn.
    act(() => h.editFiles({ themes: [], errors: [] }))
    await waitFor(() => expect(heading()).toBe('white'))
    expect(textChosen()).toBe('Plain')
  })

  it("one level alone lists only the rejected files that name it; every level lists them all", async () => {
    const files: ThemeFiles = {
      themes: [
        { file: 'clash-text.json', def: { ...ink, label: 'Fake ink' } },
        { file: 'clash-color.json', def: { id: 'default', label: 'Fake default', level: 'color', kind: 'dark', data: {} } },
      ],
      errors: [
        { file: 'broken.json', message: 'not valid JSON (x)', levels: [] },
        { file: 'icons.json', message: 'bad icon', levels: ['icon'] },
        { file: 'pack.json', message: 'bad text', levels: ['color', 'text'] },
      ],
    }
    const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent)
    const color = harness({ files, only: 'color' }).render()
    await waitFor(() => expect(alerts()).toEqual(['Theme file pack.json: bad text', 'Theme file clash-color.json: "default" is a built-in color theme; pick another id']))
    color.unmount()
    harness({ files }).render()
    const named = ['broken.json', 'icons.json', 'pack.json', 'clash-text.json', 'clash-color.json'].map((f) => `Theme file ${f}`)
    await waitFor(() => expect(alerts().map((a) => a!.split(':')[0])).toEqual(named))
  })

  it('a row that cannot be read says so and leaves the default drawn', async () => {
    const h = harness({ settings: { appearance: 'ink' } })
    h.render()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^Could not read: /))
    expect(heading()).toBe('white')
    fireEvent.click(within(textList()).getByRole('radio', { name: 'Ink' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(JSON.parse((await h.bridge.settings.get('appearance'))!)).toEqual({ text: 'ink' })
  })

  it('a pick made before the stored row is read keeps the other levels already applied', async () => {
    const h = harness({ settings: { appearance: '{"text":"plain","icon":"seti"}' } })
    applyAppearance({ text: 'plain', icon: 'seti' })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const get = h.bridge.settings.get
    h.bridge.settings.get = async (key) => (await gate, get(key))
    render(<AppearanceSettings settings={h.bridge.settings} />)
    fireEvent.click(within(textList()).getByRole('radio', { name: 'Ink' }))
    release()
    await waitFor(async () => expect(JSON.parse((await get('appearance'))!)).toEqual({ text: 'ink', icon: 'seti' }))
  })

  it('keeps the selected row while the settings broadcast is still reading the successful write', async () => {
    const h = harness({ settings: { appearance: '{"text":"plain"}' } })
    h.render()
    await waitFor(() => expect(heading()).toBe('white'))
    const { settings } = h.bridge
    const get = settings.get
    const read = deferred<void>()
    const saved = deferred<void>()
    const set = settings.set
    settings.set = async (key, value) => {
      await set(key, value)
      saved.resolve()
    }
    settings.get = async key => {
      const value = await get(key)
      if (value === '{"text":"ink"}') {
        settings.get = get
        await read.promise
        throw new Error('superseded read failed')
      }
      return value
    }
    await act(async () => {
      fireEvent.click(within(textList()).getByRole('radio', { name: 'Ink' }))
      await saved.promise
    })
    expect(heading()).toBe('white')
    expect(textChosen()).toBe('Ink')
    fireEvent.click(within(textList()).getByRole('radio', { name: 'Plain' }))
    await waitFor(async () => expect(await get('appearance')).toBe('{"text":"plain"}'))
    await act(async () => read.resolve())
    expect(textChosen()).toBe('Plain')
    const panel = render(<AppearanceSettings settings={h.bridge.settings} />)
    expect(within(panel.container).queryByRole('alert')).toBeNull()
  })

  it('applies the committed choice if reading its broadcast fails', async () => {
    const h = harness({ settings: { appearance: '{"text":"plain"}' } })
    h.render()
    await waitFor(() => expect(heading()).toBe('white'))
    const { settings } = h.bridge
    const get = settings.get
    settings.get = async key => {
      const value = await get(key)
      if (value === '{"text":"ink"}') throw new Error('read failed')
      return value
    }
    fireEvent.click(within(textList()).getByRole('radio', { name: 'Ink' }))
    await waitFor(() => expect(heading()).toBe('gold'))
    expect(textChosen()).toBe('Ink')
    expect(await get('appearance')).toBe('{"text":"ink"}')
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read: read failed')
  })

  it('a ground main failed to save is sent again on the next apply', async () => {
    document.body.style.backgroundColor = 'rgb(4, 5, 6)'
    try {
      const h = harness()
      let fail = true
      const sent: unknown[] = []
      h.bridge.themes.setGround = async (g) => {
        sent.push(g)
        if (fail) throw new Error('db busy')
      }
      h.render()
      await waitFor(() => expect(sent).toHaveLength(1))
      fail = false
      await act(() => h.bridge.settings.set('appearance', '{"text":"ink"}'))
      await waitFor(() => expect(sent).toHaveLength(2))
    } finally {
      document.body.style.backgroundColor = ''
    }
  })

  it('reports resolved file colors to the phone even when the card border is transparent', async () => {
    const def: ThemeDef = { id: 'clear', label: 'Clear', level: 'color', kind: 'light', data: { '--border-cards': 'transparent' } }
    const h = harness({ settings: { appearance: '{"color":"clear"}' }, files: { themes: [{ file: 'clear.json', def }], errors: [] } })
    // jsdom does not compute inherited CSS tokens or paint a canvas.
    const style = getComputedStyle(document.body)
    vi.spyOn(style, 'getPropertyValue').mockImplementation(key => key === '--border-cards' ? 'transparent' : '#fefefe')
    vi.spyOn(window, 'getComputedStyle').mockReturnValue(style)
    vi.spyOn(themeCore, 'colorBytes').mockImplementation(value => value === 'transparent' ? null : [254, 254, 254, 255])
    vi.stubGlobal('CSS', { supports: (_: string, value: string) => value === 'transparent' })
    try {
      await loadThemes(h.bridge)
      expect(h.grounds[0]).toMatchObject({ kind: 'light', customTheme: { id: 'clear', colors: { border: 0, canvas: 0xfefefeff } } })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([0, 0.4])('shades a file theme with opacity %s over its window ground and resets on a switch', (opacity) => {
    const background = `rgba(255, 255, 255, ${opacity})`
    const def: ThemeDef = { id: 'clear-dark', label: 'Clear', level: 'color', kind: 'dark', data: { '--bg-base': background } }
    registerFileThemes({ themes: [{ file: 'clear.json', def }], errors: [] })
    vi.spyOn(themeCore, 'colorBytes').mockReturnValue(opacity ? [255, 255, 255, 102] : null)
    applyAppearance({ color: def.id })
    const base = root.style.getPropertyValue('--footer-base')
    // Four coats of 40% white over #181818 give #e1e1e1. A transparent page leaves #181818.
    expect(parse(base).map(Math.round)).toEqual(opacity ? [225, 225, 225, 1] : [24, 24, 24, 1])
    applyAppearance({ color: 'slate' })
    expect(root.style.getPropertyValue('--footer-base')).toBe('')
  })

  it("keeps a file theme's own footer base, translucent or not, and clears it on a switch", () => {
    const def: ThemeDef = { id: 'own-footer', label: 'Own footer', level: 'color', kind: 'dark', data: { '--bg-base': 'rgba(255, 255, 255, 0.4)', '--footer-base': '#202024' } }
    registerFileThemes({ themes: [{ file: 'own.json', def }], errors: [] })
    vi.spyOn(themeCore, 'colorBytes').mockReturnValue([255, 255, 255, 102])
    applyAppearance({ color: def.id })
    expect(root.style.getPropertyValue('--footer-base')).toBe('#202024')
    applyAppearance({ color: 'slate' })
    expect(root.style.getPropertyValue('--footer-base')).toBe('')
  })

  it('a transparent page background is reported as the plain ground of its kind', async () => {
    document.body.style.backgroundColor = 'transparent'
    try {
      const h = harness()
      h.render()
      await waitFor(() => expect(h.grounds).toContainEqual({ kind: 'dark', background: '#181818' }))
    } finally {
      document.body.style.backgroundColor = ''
    }
  })

  it('tells main the ground as drawn, once per change', async () => {
    document.body.style.backgroundColor = 'rgb(1, 2, 3)'
    try {
      const h = harness()
      h.render()
      await waitFor(() => expect(h.grounds).toEqual([{ kind: 'dark', background: 'rgb(1, 2, 3)' }]))
      await act(() => h.bridge.settings.set('appearance', '{"text":"ink"}'))
      await waitFor(() => expect(heading()).toBe('gold'))
      expect(h.grounds).toHaveLength(1)
    } finally {
      document.body.style.backgroundColor = ''
    }
  })
})
