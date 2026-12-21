import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLOR_THEMES, COLOR_TOKENS, DECLARED } from '../../src/renderer/theme/color'
import { registerFileThemes, themesFor, useThemeRegistry } from '../../src/renderer/theme/core'
import { isColorValue } from '../../src/shared/colorValue'
import { checkThemeDef, checkThemeFile, type ThemeFiles } from '../../src/shared/themes'

const colorTheme = (id: string, data: Record<string, string>) => ({ id, label: id, level: 'color', kind: 'dark', data })
const color = (file: string, data: Record<string, string>): ThemeFiles['themes'][number] => ({
  file,
  def: { id: file.replace('.json', ''), label: file, level: 'color', kind: 'dark', data },
})

describe('color theme values (checked where main reads theme files)', () => {
  it('every built-in color theme passes: each sets only color tokens, each to a color', () => {
    for (const theme of COLOR_THEMES) {
      expect(() => checkThemeDef(theme)).not.toThrow()
      expect(Object.keys(theme.data).filter((name) => !COLOR_TOKENS.has(name))).toEqual([])
    }
  })

  it('accepts colors in every form a theme writes one', () => {
    for (const value of [
      '#fff', '#0d1117', '#0d1117cc', 'Transparent', 'rebeccapurple', 'currentColor',
      'rgba(230, 237, 243, 0.8)', 'rgb(10 20 30 / 50%)', 'hsl(210deg 40% 50%)', 'oklch(70% 0.1 40)',
      'var(--fg-accent-blue)', 'color-mix(in srgb, var(--fg-primary) 45%, transparent)', 'light-dark(#9a3412, #fdba74)',
      'oklch(from var(--fg-accent-blue) l min(c, 0.131) 38.75)', 'rgb(calc(10 + 5) 20 30)',
    ]) {
      expect(isColorValue(value)).toBe(true)
    }
  })

  it('rejects a value that is not a color', () => {
    for (const value of [
      '12px', '2rem', 'bold', 'none', '0', '"red"', "'#fff'", 'red blue', '#ff', '#fffff', 'rgb(1, 2, 3) red',
      'rgb(1, 2, 3', 'linear-gradient(red, blue)', 'calc(1px + 2px)', 'expression(alert(1))', 'red; --padding-md: 40px',
      'var(--a, image-set(x))',
    ]) {
      expect(isColorValue(value)).toBe(false)
    }
  })

  it('rejects a text theme value that can load a resource, so no token a color can name holds one', () => {
    const text = (data: Record<string, string>) => JSON.stringify({ id: 'type', label: 'Type', level: 'text', data })
    expect(() => checkThemeFile(text({ '--text-body': 'url(https://example.com/a.png)' }))).toThrow('text theme "type" data "--text-body" can load a resource')
    expect(() => checkThemeFile(text({ '--text-body': '-webkit-image-set("a.png" 1x)' }))).toThrow('can load a resource')
    // A name that merely contains "image" loads nothing.
    expect(() => checkThemeFile(text({ '--text-body': 'var(--image-tint)' }))).not.toThrow()
  })

  it('rejects a value that can load a resource, even hidden in a fallback or an escape, with why', () => {
    for (const value of ['url(https://example.com/a.png)', 'var(--nowhere, url(https://example.com/a.png))', 'URL(x)', 'image-set("a.png" 1x)', 'u\\72l(x)']) {
      expect(() => checkThemeFile(JSON.stringify(colorTheme('photo', { '--bg-base': value })))).toThrow(
        'color theme "photo" data "--bg-base" can load a resource; a color theme sets colors only',
      )
    }
  })

  it('rejects a color token set to something that is not a color, with the value', () => {
    expect(() => checkThemeFile(JSON.stringify(colorTheme('words', { '--fg-primary': '12px' })))).toThrow(
      'color theme "words" data "--fg-primary" value "12px" is not a color',
    )
  })
})

describe('color theme tokens (checked by the color level, which reads the stylesheets)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    registerFileThemes({ themes: [], errors: [] })
    vi.restoreAllMocks()
  })

  it('allows every color token the stylesheets declare and none of their other tokens', () => {
    // What a token is, by its name: a new token outside these families is taken for a color, so a new size or font
    // fails here until it is named, and a new color the check would refuse fails here too.
    const notColor = /^--(type|padding|size|gap|motion|shadow|font|cx-font|border-radius|border-width)-/
    const declared = Object.keys(DECLARED)
    expect(declared.filter((name) => COLOR_TOKENS.has(name) !== !notColor.test(name))).toEqual([])
    expect(declared.filter((name) => !notColor.test(name)).length).toBeGreaterThan(100)
    for (const name of ['--cx-gray-1000', '--bg-base', '--fg-data-sky-2', '--status-needs-you', '--tooltip-bg', '--host-claude', '--host-codex', '--host-gemini']) {
      expect(COLOR_TOKENS.has(name)).toBe(true)
    }
    // Each family named above is one the stylesheets declare, so the check above covers real tokens.
    for (const name of ['--padding-md', '--gap-sm', '--border-radius-md', '--border-width-thin', '--type-body-sm-size', '--font-mono', '--font-font-family-body', '--cx-font-sans', '--size-height-standard-xs', '--shadow-raised', '--motion-quick']) {
      expect(declared).toContain(name)
      expect(COLOR_TOKENS.has(name)).toBe(false)
    }
  })

  it('a theme file may set the color tokens no built-in sets', () => {
    const eight = {
      '--sidebar-bg': '#1b1b1f',
      '--footer-bg': 'rgb(20, 20, 24)',
      '--footer-warning': '#b07a1a',
      '--footer-error': 'oklch(55% 0.18 25)',
      '--cx-text': '#e6edf3',
      '--cx-white': 'white',
      '--status-done': 'var(--cx-gray-500)',
      '--status-previous': 'color-mix(in srgb, #94a3b8 80%, black)',
    }
    registerFileThemes({ themes: [color('own.json', eight)], errors: [] })
    const { result } = renderHook(() => useThemeRegistry())
    expect(result.current.fileErrors).toEqual([])
    expect(themesFor('color').map((t) => t.id)).toContain('own')
  })

  it('a theme file that sets a size or spacing token is rejected whole, its reason listed with the theme file errors', () => {
    const sepia = { file: 'pack.json', def: { id: 'sepia-pack', label: 'Sepia', level: 'text' as const, data: { '--text-heading': 'black' } } }
    registerFileThemes({
      themes: [
        color('roomy.json', { '--bg-base': '#101010', '--padding-md': '24px' }),
        color('pack.json', { '--type-body-sm-size': 'red' }),
        sepia,
        color('fine.json', { '--bg-base': '#101010', '--host-claude': 'oklch(70% 0.1 40)', '--border-cards': 'transparent' }),
      ],
      errors: [{ file: 'photo.json', message: 'color theme "photo" data "--bg-base" can load a resource; a color theme sets colors only', levels: ['color'] }],
    })
    const { result } = renderHook(() => useThemeRegistry())
    expect(result.current.fileErrors).toEqual([
      { file: 'photo.json', message: 'color theme "photo" data "--bg-base" can load a resource; a color theme sets colors only', levels: ['color'] },
      { file: 'roomy.json', message: 'color theme "roomy" data "--padding-md" is not a color token', levels: ['color'] },
      { file: 'pack.json', message: 'color theme "pack" data "--type-body-sm-size" is not a color token', levels: ['color', 'text'] },
    ])
    // Only the file that sets color tokens alone is offered; the rejected pack's text theme goes with it.
    expect(themesFor('color').filter((t) => t.label.endsWith('.json')).map((t) => t.id)).toEqual(['fine'])
    expect(themesFor('text').map((t) => t.id)).not.toContain('sepia-pack')
    expect(console.warn).toHaveBeenCalledWith('[themes] roomy.json rejected: color theme "roomy" data "--padding-md" is not a color token')
  })
})
