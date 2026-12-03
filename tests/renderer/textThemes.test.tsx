import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkThemeDef } from '../../src/shared/themes'
import { applyAppearance, registerFileThemes, themesFor } from '../../src/renderer/theme/core'
import { TEXT_VAR_NAMES, TOKEN_KINDS } from '../../src/shared/textTheme'
import { Markdown } from '../../src/renderer/thread/Markdown'
import { TEXT_THEMES } from '../../src/renderer/theme/text'
import { EDITOR_TEXT } from '../../src/renderer/theme/text/editors'

const root = resolve(__dirname, '../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')
const declared = new Set([...`${read('src/design-system/tokens.css')}\n${read('src/renderer/theme.css')}`.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]))
const expectedNames = [...TEXT_VAR_NAMES].sort()
const theme = (id: string) => TEXT_THEMES.find((t) => t.id === id)!
const rootVar = (name: string) => document.documentElement.style.getPropertyValue(name)

/** One side of a value: a token, `var(--a)`, or an editor theme's own color, `#rrggbb`. */
const SIDE = String.raw`var\((--[\w-]+)\)|(#[0-9a-f]{6})`
/**
 * What a value draws from, light ground first: `var(--a)`, or `light-dark(<light>, <dark>)` for a theme that follows
 * its ground. A token comes back as its name, a color as itself.
 */
function tokensOf(value: string): string[] | undefined {
  const one = new RegExp(`^(?:${SIDE})$`).exec(value)
  if (one) return [one[1] ?? one[2]]
  const pair = new RegExp(`^light-dark\\((?:${SIDE}), (?:${SIDE})\\)$`).exec(value)
  return pair ? [pair[1] ?? pair[2], pair[3] ?? pair[4]] : undefined
}

describe('text themes', () => {
  it('ships Orbit (the default) first, then Paper, Dusk and the editor themes; an editor theme names the ground its colors are for', () => {
    expect(TEXT_THEMES.map((t) => [t.id, t.label, t.kind])).toEqual([
      ['default', 'Orbit', undefined],
      ['paper', 'Paper', undefined],
      ['dusk', 'Dusk', undefined],
      ...EDITOR_TEXT.map((t) => [t.id, t.label, t.kind]),
    ])
  })

  it('an editor theme draws its own colors on its own ground and Orbit on the other', () => {
    const dracula = EDITOR_TEXT.find((t) => t.id === 'dracula')!
    expect(theme('dracula').data['--text-syn-keyword']).toBe(`light-dark(var(--fg-data-lilac-2), ${dracula.colors['syn-keyword']})`)
    const latte = EDITOR_TEXT.find((t) => t.id === 'catppuccin-latte')!
    expect(theme('catppuccin-latte').data['--text-heading']).toBe(`light-dark(${latte.colors.heading}, var(--fg-data-sky-4))`)
  })

  it.each(TEXT_THEMES.map((t) => [t.id, t] as const))('%s sets every text variable from declared tokens, as a valid theme file would', (_id, def) => {
    expect(checkThemeDef(JSON.parse(JSON.stringify(def)))).toEqual(def)
    expect(Object.keys(def.data).sort()).toEqual(expectedNames)
    for (const [name, value] of Object.entries(def.data)) {
      const tokens = tokensOf(value)
      expect(tokens, `${def.id} ${name}: ${value}`).toBeDefined()
      for (const token of tokens!.filter((t) => t.startsWith('--'))) expect(declared.has(token), `${def.id} ${name}: ${token} is not a declared token`).toBe(true)
    }
  })

  it('draws on dark scales for a light ground and light scales for a dark one', () => {
    expect(theme('default').data['--text-heading']).toBe('light-dark(var(--fg-data-blue-1), var(--fg-data-sky-4))')
    expect(theme('paper').data['--text-heading']).toBe('light-dark(var(--fg-data-lilac-1), var(--fg-data-lilac-4))')
  })

  it('gives the elements a long answer mixes different colors, on each ground, in every theme', () => {
    const apart = ['body', 'heading', 'strong', 'em', 'link', 'code', 'quote', 'table-head', 'user', 'tool-name']
    for (const def of TEXT_THEMES) {
      for (const side of [0, 1]) {
        // A value the same on both grounds is one token; a light-dark() pair gives the light one first.
        const picked = apart.map((n) => {
          const tokens = tokensOf(def.data[`--text-${n}`])!
          return tokens[Math.min(side, tokens.length - 1)]
        })
        expect(new Set(picked).size, `${def.id} ${side ? 'dark' : 'light'}`).toBe(apart.length)
      }
    }
  })

  it('every token kind has its own class, colored by its own variable', () => {
    const css = read('src/renderer/thread/Markdown.module.css')
    for (const kind of TOKEN_KINDS) expect(css, kind).toMatch(new RegExp(`\\.${kind} \\{\\n  color: var\\(--text-syn-${kind}\\);`))
  })

  it('the viewer CSS reads only the variables the themes set, and uses every one', () => {
    const css = read('src/renderer/thread/Markdown.module.css') + read('src/renderer/thread/ThreadView.module.css')
    const used = [...new Set([...css.matchAll(/var\((--text-[\w-]+)\)/g)].map((m) => m[1]))].sort()
    expect(used).toEqual(expectedNames)
  })
})

describe('the text level in the theme core', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    applyAppearance({})
  })

  it('is registered with its themes', () => {
    expect(themesFor('text').map((t) => t.id)).toEqual(['default', 'paper', 'dusk', ...EDITOR_TEXT.map((t) => t.id)])
  })

  it('draws the default when the Appearance names no text theme', () => {
    applyAppearance({})
    expect(rootVar('--text-heading')).toBe(theme('default').data['--text-heading'])
  })

  it('applies the chosen theme, and a switch replaces every value', () => {
    applyAppearance({ text: 'paper' })
    expect(rootVar('--text-heading')).toBe('light-dark(var(--fg-data-lilac-1), var(--fg-data-lilac-4))')
    applyAppearance({ text: 'dusk' })
    for (const [name, value] of Object.entries(theme('dusk').data)) expect(rootVar(name)).toBe(value)
  })

  it('a theme file that sets only some variables keeps Orbit for the rest', () => {
    registerFileThemes({ themes: [{ file: 'mine.json', def: { id: 'mine', label: 'Mine', level: 'text', data: { '--text-heading': 'gold' } } }], errors: [] })
    try {
      applyAppearance({ text: 'dusk' })
      applyAppearance({ text: 'mine' })
      expect(rootVar('--text-heading')).toBe('gold')
      expect(rootVar('--text-quote-rule')).toBe(theme('default').data['--text-quote-rule'])
      expect(rootVar('--text-syn-keyword')).toBe(theme('default').data['--text-syn-keyword'])
    } finally {
      registerFileThemes({ themes: [], errors: [] })
    }
  })

  it('an unknown id draws the default and says so', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    applyAppearance({ text: 'gone' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"gone"'))
    expect(rootVar('--text-heading')).toBe(theme('default').data['--text-heading'])
  })
})

describe('Markdown code blocks', () => {
  it('colors a fenced block by its language and keeps its text whole', () => {
    const { container } = render(<Markdown text={'```ts\nconst n = 1 // one\n```'} onOpenLink={() => {}} />)
    const code = container.querySelector('pre code')!
    expect(code.textContent).toBe('const n = 1 // one')
    const spans = [...code.querySelectorAll('span')].map((s) => [s.textContent, s.className.match(/^_?([a-z]+)/)?.[1]])
    expect(spans).toEqual([
      ['const', 'keyword'],
      ['1', 'number'],
      ['// one', 'comment'],
    ])
  })

  it('leaves an unknown language as plain text', () => {
    const { container } = render(<Markdown text={'```brainfuck\n+[-]\n```'} onOpenLink={() => {}} />)
    expect(container.querySelector('pre code')!.querySelectorAll('span')).toHaveLength(0)
    expect(container.querySelector('pre code')!.textContent).toBe('+[-]')
  })
})
