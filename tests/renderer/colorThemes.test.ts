import { describe, expect, it } from 'vitest'
import { type ColorTheme, COLOR_THEMES } from '../../src/renderer/theme/color'
import { EDITOR_DARK, EDITOR_LIGHT } from '../../src/renderer/theme/color/editors'
import { activeTheme, applyAppearance } from '../../src/renderer/theme/core'
import { declaredVars, HIGHLIGHTS } from '../../src/renderer/theme/color/light'
import { TEXT_THEMES } from '../../src/renderer/theme/text'
import { EDITOR_TEXT } from '../../src/renderer/theme/text/editors'
import { TEXT_VARS, type TextVar, textVar } from '../../src/shared/textTheme'
import { SYSTEM_COLOR } from '../../src/shared/themes'
import { contrast, deltaE, onGround, over, painted, parse, ratio, resolve, rootBlock, tokensOf } from './contrast'

const byId = (id: string) => COLOR_THEMES.find((t) => t.id === id)!
const EDITOR = [...EDITOR_DARK, ...EDITOR_LIGHT]
const hasColorTheme = (id: string) => COLOR_THEMES.some((t) => t.id === id)
/** A text theme's ground: its own color theme, or Orbit's built-in one of its kind when it has none. */
const groundOf = ({ id, kind }: { id: string; kind: string }) => byId(hasColorTheme(id) ? id : kind === 'light' ? 'light' : 'default')

const STATUSES = ['--status-working', '--status-needs-you', '--status-ready-to-review', '--status-recent', '--status-ready', '--status-done']

/** Text that must read at 4.5:1, on the grounds it is set on. */
const PAIRS: [fg: string, bg: string][] = [
  ...['--fg-primary', '--fg-secondary', '--fg-tertiary', '--fg-accent-blue', '--fg-system-success', '--fg-system-warning', '--fg-system-destructive'].flatMap(
    (fg): [string, string][] => [
      [fg, '--bg-base'],
      [fg, '--bg-elevation-1'],
    ],
  ),
  ...['--fg-accent-lilac', '--fg-accent-pink'].map((fg): [string, string] => [fg, '--bg-base']),
  // Settings' sidebar: its title and sections (primary) and quieter labels (secondary). It sets no tertiary text.
  ...['--fg-primary', '--fg-secondary'].map((fg): [string, string] => [fg, '--sidebar-bg']),
  // Status marks text and icons on the board's base and on its cards.
  ...STATUSES.flatMap((fg): [string, string][] => [
    [fg, '--bg-base'],
    [fg, '--bg-elevation-1'],
  ]),
  // A primary button's label: the inverse text on its fill.
  ['--fg-inverse-primary', '--bg-interactive-primary-enabled'],
  ['--tooltip-fg', '--tooltip-bg'],
]

/**
 * Held to 3:1: semibold button labels (the default theme's white on its red destructive fill is 3.55:1 today), and the
 * host marks, icons (WCAG 1.4.11), on the page and on their ghost button's hover and focus fills.
 */
const LABEL_PAIRS: [fg: string, bg: string][] = [
  ['--fg-inverse-primary', '--bg-interactive-destructive-enabled'],
  ...['--host-claude', '--host-codex', '--host-gemini', '--host-dot'].flatMap((fg): [string, string][] => [
    [fg, '--bg-base'],
    [fg, '--bg-interactive-ghost-hover'],
    [fg, '--bg-interactive-ghost-focus'],
  ]),
]

describe('color themes', () => {
  it("SYSTEM_COLOR, the theme a first run starts on, names a built-in color theme of each of the Mac's kinds", () => {
    for (const kind of ['light', 'dark'] as const) expect(byId(SYSTEM_COLOR[kind])?.kind).toBe(kind)
  })

  it('ship the default, Slate and the editor darks, then Light and the editor lights', () => {
    expect(COLOR_THEMES.map((t) => [t.id, t.kind])).toEqual([
      ['default', 'dark'],
      ['slate', 'dark'],
      ['cursor-dark', 'dark'],
      ['github-dark', 'dark'],
      ['one-dark-pro', 'dark'],
      ['dracula', 'dark'],
      ['night-owl', 'dark'],
      ['tokyo-night', 'dark'],
      ['catppuccin-mocha', 'dark'],
      ['nord', 'dark'],
      ['solarized-dark', 'dark'],
      ['light', 'light'],
      ['ayu-light', 'light'],
      ['catppuccin-latte', 'light'],
      ['atom-one-light', 'light'],
      ['solarized-light', 'light'],
    ])
    expect(byId('default').data).toEqual({})
  })

  it('light restores the design system tokens theme.css overrides', () => {
    const vars = byId('light').data
    expect(vars['--bg-base']).toBe('#ffffff')
    expect(vars['--fg-primary']).toBe('rgba(0, 0, 0, 0.92)')
    // Colors only: the design system's radii stay with whoever sets them.
    expect(Object.keys(vars).filter((n) => n.startsWith('--border-radius'))).toEqual([])
    for (const name of Object.keys(declaredVars(rootBlock)).filter((n) => /^--(fg|bg|border)-/.test(n))) expect(vars, name).toHaveProperty(name)
  })

  const each = COLOR_THEMES.map((t) => [t.id, t] as const)

  it.each(each)('%s defines every color token theme.css draws with, as a painted color', (_id, theme) => {
    const tokens = tokensOf(theme)
    const names = Object.keys(declaredVars(rootBlock)).filter((n) => /^--(fg|bg|border|status|tooltip|tag|sidebar|host)-/.test(n))
    for (const name of names) expect(() => parse(resolve(tokens, name)), `${theme.id} ${name}`).not.toThrow()
  })

  it.each(each)('%s keeps the footer distinct and close to the page color', (_id, theme) => {
    const tokens = tokensOf(theme)
    const difference = deltaE(painted(tokens, '--bg-base'), painted(tokens, '--footer-bg'))
    expect(difference).toBeGreaterThan(2)
    expect(difference).toBeLessThan(5)
  })

  it('keeps a visible edge on a custom theme with a black background', () => {
    const tokens = { ...tokensOf(byId('default')), '--bg-base': '#000000' }
    expect(deltaE(painted(tokens, '--bg-base'), painted(tokens, '--footer-bg'))).toBeGreaterThan(2)
  })

  it.each(each)('%s keeps usage figures and composer notices legible on the footer', (_id, theme) => {
    const tokens = tokensOf(theme)
    const light = theme.kind === 'light'
    const tones = light ? ['--footer-warning', '--footer-error'] : ['--fg-system-warning', '--fg-system-destructive']
    for (const fg of ['--fg-secondary', ...tones]) expect(contrast(tokens, fg, '--footer-bg'), fg).toBeGreaterThanOrEqual(4.5)
  })

  // Recent shares ready to review's color and done shares ready's, as in theme.css; the four columns' colors differ.
  it.each(each)('%s keeps the board statuses apart: working, needs you, ready to review, ready', (_id, theme) => {
    const tokens = tokensOf(theme)
    const columns = ['--status-working', '--status-needs-you', '--status-ready-to-review', '--status-ready']
    const statuses = columns.map((n) => [n, painted(tokens, n)] as const)
    const pairs = statuses.flatMap(([a, ca], i) => statuses.slice(i + 1).map(([b, cb]) => ({ a, b, dE: Number(deltaE(ca, cb).toFixed(1)) })))
    expect(pairs.filter((p) => p.dE < 15)).toEqual([])
  })

  it.each(COLOR_THEMES.map((t) => [t.id, t] as const))('%s keeps text readable at 4.5:1', (_id, theme) => {
    const tokens = tokensOf(theme)
    const ratios = (pairs: [string, string][]) => pairs.map(([fg, bg]) => ({ fg, bg, ratio: Number(contrast(tokens, fg, bg).toFixed(2)) }))
    expect(ratios(PAIRS).filter((p) => p.ratio < 4.5)).toEqual([])
    expect(ratios(LABEL_PAIRS).filter((p) => p.ratio < 3)).toEqual([])
  })

  it('HIGHLIGHTS names every highlight theme.css draws from --cx-hover and --cx-press, so the light themes halve them too', () => {
    const fromHover = Object.entries(declaredVars(rootBlock)).filter(([, value]) => /^var\(--cx-(hover|press)\)$/.test(value))
    expect(fromHover.map(([name]) => name).sort()).toEqual([...HIGHLIGHTS].sort())
  })

  // Text on a highlight: every PAIRS entry of primary, secondary or tertiary text on its surface.
  const UNDER_HIGHLIGHTS = PAIRS.filter(([fg]) => ['--fg-primary', '--fg-secondary', '--fg-tertiary'].includes(fg))

  it.each(each)('%s keeps text readable on its hover, open and selected highlights', (_id, theme) => {
    const tokens = tokensOf(theme)
    const low = UNDER_HIGHLIGHTS.flatMap(([fg, surface]) =>
      HIGHLIGHTS.map((highlight) => {
        const ground = over(parse(resolve(tokens, highlight)), painted(tokens, surface))
        return { fg, highlight, surface, ratio: ratio(parse(resolve(tokens, fg)), ground) }
      }),
    )
    // Unrounded: 4.497:1 misses the bar.
    expect(low.filter((p) => p.ratio < 4.5)).toEqual([])
  })
})

describe('editor themes', () => {
  it('each sets the same tokens as the others of its kind, so none leaves one to the theme before it', () => {
    for (const group of [EDITOR_DARK, EDITOR_LIGHT]) {
      const keys = Object.keys(group[0].data).sort()
      for (const theme of group) expect(Object.keys(theme.data).sort(), theme.id).toEqual(keys)
    }
    // A dark one replaces the whole Codex palette Slate does; a light one carries Light's tokens under its own.
    const carries = (group: readonly ColorTheme[], from: string) => {
      for (const theme of group) for (const name of Object.keys(byId(from).data)) expect(theme.data, `${theme.id} ${name}`).toHaveProperty(name)
    }
    carries(EDITOR_DARK, 'slate')
    carries(EDITOR_LIGHT, 'light')
  })

  it('each color theme has a text theme of the same id and name, and each of those a color theme of its kind', () => {
    const text = new Map(TEXT_THEMES.map((t) => [t.id, t.label]))
    for (const theme of EDITOR) expect(text.get(theme.id), theme.id).toBe(theme.label)
    expect(EDITOR_TEXT.filter((t) => hasColorTheme(t.id)).map((t) => [t.id, t.label, t.kind])).toEqual(EDITOR.map((t) => [t.id, t.label, t.kind]))
  })

  it.each(EDITOR_TEXT.map((t) => [t.id, t] as const))('%s text colors read on their color theme: 4.5:1, the quote rule 3:1', (_id, text) => {
    const tokens = tokensOf(groundOf(text))
    const ratio = (name: TextVar, bg: string) => Number(contrast(tokens, text.colors[name], bg).toFixed(2))
    const low = TEXT_VARS.flatMap((name) => ['--bg-base', '--bg-elevation-1'].map((bg) => ({ name, bg, ratio: ratio(name, bg) }))).filter(
      (p) => p.ratio < (p.name === 'quote-rule' ? 3 : 4.5),
    )
    expect(low).toEqual([])
    // The text level draws these on the theme's own ground.
    const def = TEXT_THEMES.find((t) => t.id === text.id)!
    for (const name of TEXT_VARS) expect(def.data[textVar(name)]).toContain(text.colors[name])
  })
})

/**
 * Pairings of an editor text theme with another editor's color theme whose user or link color reads under 4.5:1 on that
 * color theme's raised surface, where the prompt box and the thread's sent turns sit: a palette drawn for one ground on
 * another. Each color is held to what it reads today (rounded down), so none gets worse, until the editor themes are
 * tuned for each other's grounds. Orbit's own text themes, and a text theme on its own color theme, meet 4.5:1.
 */
const SHORT_TODAY: Record<string, { user?: number; link?: number }> = {
  'atom-one-light + ayu-light': { user: 3.99, link: 3.99 },
  'atom-one-light + cursor-light': { user: 3.93 },
  'atom-one-light + github-light': { user: 4.10, link: 4.31 },
  'ayu-light + cursor-light': { user: 4.48 },
  'catppuccin-latte + atom-one-light': { link: 4.47 },
  'catppuccin-latte + ayu-light': { user: 3.95, link: 3.95 },
  'catppuccin-latte + cursor-light': { user: 3.88 },
  'catppuccin-latte + github-light': { user: 4.05, link: 4.26 },
  'catppuccin-mocha + solarized-dark': { link: 4.36 },
  'dracula + solarized-dark': { link: 4.09 },
  'nord + github-dark': { link: 3.98 },
  'nord + night-owl': { link: 4.37 },
  'nord + one-dark-pro': { user: 4.24, link: 4.25 },
  'nord + solarized-dark': { link: 3.49 },
  'solarized-light + atom-one-light': { user: 4.47, link: 4.44 },
  'solarized-light + ayu-light': { user: 3.92, link: 3.92 },
  'solarized-light + catppuccin-latte': { user: 4.49 },
  'solarized-light + cursor-light': { user: 3.85 },
  'solarized-light + github-light': { user: 4.02, link: 4.23 },
}

describe('every color theme with every text theme', () => {
  const pairings = COLOR_THEMES.flatMap((color) => TEXT_THEMES.map((text) => [`${color.id} + ${text.id}`, color, text] as const))

  // The user color is what is typed in the prompt box and the sent turn in the thread; the link color is the prompt
  // box's controls and the thread's links.
  it.each(pairings)('%s keeps its user and link colors readable on the raised surface', (pair, color, text) => {
    const tokens = { ...tokensOf(color), ...onGround(text.data, color.kind ?? 'dark') }
    const short = SHORT_TODAY[pair] ?? {}
    const user = contrast(tokens, '--text-user', '--bg-elevation-1')
    const link = contrast(tokens, '--text-link', '--bg-elevation-1')
    expect(user).toBeGreaterThanOrEqual(short.user ?? 4.5)
    expect(link).toBeGreaterThanOrEqual(short.link ?? 4.5)
    // A listed color that now reads at 4.5:1 comes off the list.
    if (short.user !== undefined) expect(user).toBeLessThan(4.5)
    if (short.link !== undefined) expect(link).toBeLessThan(4.5)
  })

  it('lists only editor text themes on another editor color theme', () => {
    const editors = new Set(EDITOR_TEXT.map((t) => t.id))
    const listed = Object.keys(SHORT_TODAY).map((pair) => pair.split(' + ') as [string, string])
    expect(listed.filter(([color, text]) => !editors.has(text) || color === text || !hasColorTheme(color))).toEqual([])
  })
})

describe('the color level', () => {
  it('swaps one theme for another on :root and sets the page light or dark', () => {
    const root = document.documentElement
    try {
      applyAppearance({ color: 'light' })
      expect(root.style.getPropertyValue('--bg-base')).toBe('#ffffff')
      expect(root.style.colorScheme).toBe('light')
      expect(root.dataset.themeKind).toBe('light')
      applyAppearance({ color: 'slate' })
      expect(root.style.getPropertyValue('--bg-base')).toBe('')
      expect(root.style.getPropertyValue('--cx-gray-900')).toBe('#1b1e24')
      expect(root.style.colorScheme).toBe('dark')
      expect(root.dataset.themeKind).toBe('dark')
      applyAppearance({})
      expect(root.style.getPropertyValue('--cx-gray-900')).toBe('')
      expect(activeTheme('color')?.id).toBe('default')
    } finally {
      applyAppearance({})
    }
  })
})
