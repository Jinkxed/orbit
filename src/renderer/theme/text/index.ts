/**
 * Text themes: the thread viewer's Markdown and code coloring, the "editor" level under the color theme. Each theme
 * sets the same `--text-*` custom properties, which the thread viewer reads, and the prompt box its user and link
 * colors (SessionComposer.module.css); colorThemes.test.ts holds those two at 4.5:1 on every color theme but the editor
 * pairings it lists. Values point at the
 * design system's data scales (`--fg-data-*`), which every color theme keeps, plus the color theme's own foreground tokens
 * for body text and comments. Themes are data only, the shape a theme file has.
 */
import { TEXT_VARS, textVar, type TextVar } from '../../../shared/textTheme'
import { applyVars, registerLevel, registerThemes, type ThemeDef } from '../core'
import { EDITOR_TEXT, type EditorTextTheme } from './editors'

const v = (token: string): string => `var(--${token})`

type TextTheme = ThemeDef<Record<string, string>>
/** A token name (without `--`) for each text variable. */
type Palette = Record<TextVar, string>

/**
 * A text theme is a pair of palettes: the dark ends of the data scales for a light ground and the light ends for a
 * dark one. CSS light-dark() picks by the page's color-scheme, which the color theme sets, so every text theme suits
 * every color theme.
 */
const theme = (id: string, label: string, light: Palette, dark: Palette): TextTheme => ({
  id,
  label,
  level: 'text',
  data: Object.fromEntries(
    TEXT_VARS.map((name) => [textVar(name), light[name] === dark[name] ? v(light[name]) : `light-dark(${v(light[name])}, ${v(dark[name])})`]),
  ),
})

/** Orbit's own: cool headings, warm bold, lilac italics. */
const orbitLight: Palette = {
  body: 'fg-primary',
  heading: 'fg-data-blue-1',
  subheading: 'fg-data-blue-2',
  strong: 'fg-data-orange-1',
  em: 'fg-data-lilac-2',
  del: 'fg-tertiary',
  link: 'fg-data-blue-2',
  code: 'fg-data-pink-1',
  'code-block': 'fg-primary',
  quote: 'fg-data-emerald-1',
  'quote-rule': 'fg-data-emerald-2',
  'list-marker': 'fg-data-blue-2',
  'table-head': 'fg-data-lilac-1',
  user: 'fg-data-sky-1',
  'tool-name': 'fg-data-amber-1',
  'tool-target': 'fg-tertiary',
  'syn-keyword': 'fg-data-lilac-2',
  'syn-string': 'fg-data-emerald-1',
  'syn-number': 'fg-data-orange-1',
  'syn-comment': 'fg-tertiary',
  'syn-function': 'fg-data-blue-1',
  'syn-type': 'fg-data-amber-1',
  'syn-property': 'fg-data-sky-1',
  'syn-variable': 'fg-data-pink-1',
  'syn-tag': 'fg-data-blue-1',
  'syn-attr': 'fg-data-orange-1',
  'syn-meta': 'fg-data-lilac-1',
  'syn-added': 'fg-data-emerald-1',
  'syn-removed': 'fg-data-red',
}

const orbitDark: Palette = {
  body: 'fg-primary',
  heading: 'fg-data-sky-4',
  subheading: 'fg-data-sky-3',
  strong: 'fg-data-amber-4',
  em: 'fg-data-lilac-4',
  del: 'fg-tertiary',
  link: 'fg-data-sky-3', // fg-data-blue-3 read under 4.5:1 on Nord
  code: 'fg-data-orange-4',
  'code-block': 'fg-primary',
  quote: 'fg-data-pink-4',
  'quote-rule': 'fg-data-lilac-3',
  'list-marker': 'fg-data-sky-3',
  'table-head': 'fg-data-emerald-4',
  user: 'fg-data-blue-4',
  'tool-name': 'fg-data-emerald-3',
  'tool-target': 'fg-tertiary',
  'syn-keyword': 'fg-data-lilac-4',
  'syn-string': 'fg-data-emerald-3',
  'syn-number': 'fg-data-orange-3',
  'syn-comment': 'fg-tertiary',
  'syn-function': 'fg-data-sky-3',
  'syn-type': 'fg-data-amber-3',
  'syn-property': 'fg-data-sky-4',
  'syn-variable': 'fg-data-amber-4',
  'syn-tag': 'fg-data-pink-3',
  'syn-attr': 'fg-data-orange-4',
  'syn-meta': 'fg-data-lilac-3',
  'syn-added': 'fg-data-emerald-3',
  'syn-removed': 'fg-data-pink-3',
}

/** Warmer: lilac headings, pink bold, amber strings. */
const paperLight: Palette = {
  body: 'fg-primary',
  heading: 'fg-data-lilac-1',
  subheading: 'fg-data-lilac-2',
  strong: 'fg-data-pink-1',
  em: 'fg-data-sky-1',
  del: 'fg-tertiary',
  link: 'fg-data-blue-2',
  code: 'fg-data-orange-1',
  'code-block': 'fg-primary',
  quote: 'fg-data-amber-1',
  'quote-rule': 'fg-data-amber-2',
  'list-marker': 'fg-data-lilac-2',
  'table-head': 'fg-data-emerald-1',
  user: 'fg-data-blue-1',
  'tool-name': 'fg-data-lilac-2',
  'tool-target': 'fg-tertiary',
  'syn-keyword': 'fg-data-pink-1',
  'syn-string': 'fg-data-amber-1',
  'syn-number': 'fg-data-lilac-2',
  'syn-comment': 'fg-tertiary',
  'syn-function': 'fg-data-emerald-1',
  'syn-type': 'fg-data-sky-1',
  'syn-property': 'fg-data-blue-1',
  'syn-variable': 'fg-data-orange-1',
  'syn-tag': 'fg-data-lilac-1',
  'syn-attr': 'fg-data-emerald-1',
  'syn-meta': 'fg-data-sky-1',
  'syn-added': 'fg-data-emerald-1',
  'syn-removed': 'fg-data-red',
}

const paperDark: Palette = {
  body: 'fg-primary',
  heading: 'fg-data-lilac-4',
  subheading: 'fg-data-lilac-3',
  strong: 'fg-data-pink-4',
  em: 'fg-data-sky-4',
  del: 'fg-tertiary',
  link: 'fg-data-sky-3', // fg-data-blue-3 read under 4.5:1 on Nord
  code: 'fg-data-orange-4',
  'code-block': 'fg-primary',
  quote: 'fg-data-amber-4',
  'quote-rule': 'fg-data-amber-3',
  'list-marker': 'fg-data-lilac-3',
  'table-head': 'fg-data-emerald-4',
  user: 'fg-data-blue-4',
  'tool-name': 'fg-data-lilac-3',
  'tool-target': 'fg-tertiary',
  'syn-keyword': 'fg-data-pink-3',
  'syn-string': 'fg-data-amber-4',
  'syn-number': 'fg-data-lilac-4',
  'syn-comment': 'fg-tertiary',
  'syn-function': 'fg-data-emerald-3',
  'syn-type': 'fg-data-sky-3',
  'syn-property': 'fg-data-blue-4',
  'syn-variable': 'fg-data-orange-3',
  'syn-tag': 'fg-data-lilac-4',
  'syn-attr': 'fg-data-emerald-4',
  'syn-meta': 'fg-data-sky-4',
  'syn-added': 'fg-data-emerald-3',
  'syn-removed': 'fg-data-pink-3',
}

/** More separation: pink headings and keywords, amber code. */
const duskLight: Palette = {
  body: 'fg-primary',
  heading: 'fg-data-pink-1',
  subheading: 'fg-data-pink-2',
  strong: 'fg-data-orange-1',
  em: 'fg-data-sky-1',
  del: 'fg-tertiary',
  link: 'fg-data-blue-2',
  code: 'fg-data-amber-1',
  'code-block': 'fg-primary',
  quote: 'fg-data-lilac-1',
  'quote-rule': 'fg-data-pink-2',
  'list-marker': 'fg-data-amber-1',
  'table-head': 'fg-data-emerald-1',
  user: 'fg-data-blue-1',
  'tool-name': 'fg-data-lilac-2',
  'tool-target': 'fg-tertiary',
  'syn-keyword': 'fg-data-pink-1',
  'syn-string': 'fg-data-amber-1',
  'syn-number': 'fg-data-lilac-2',
  'syn-comment': 'fg-tertiary',
  'syn-function': 'fg-data-emerald-1',
  'syn-type': 'fg-data-sky-1',
  'syn-property': 'fg-data-blue-1',
  'syn-variable': 'fg-data-orange-1',
  'syn-tag': 'fg-data-pink-1',
  'syn-attr': 'fg-data-emerald-1',
  'syn-meta': 'fg-data-lilac-1',
  'syn-added': 'fg-data-emerald-1',
  'syn-removed': 'fg-data-pink-2',
}

const duskDark: Palette = {
  body: 'fg-primary',
  heading: 'fg-data-pink-4',
  subheading: 'fg-data-pink-3',
  strong: 'fg-data-orange-4',
  em: 'fg-data-sky-4',
  del: 'fg-tertiary',
  link: 'fg-data-sky-3',
  code: 'fg-data-amber-3',
  'code-block': 'fg-primary',
  quote: 'fg-data-lilac-4',
  'quote-rule': 'fg-data-pink-3',
  'list-marker': 'fg-data-amber-3',
  'table-head': 'fg-data-emerald-4',
  user: 'fg-data-blue-4',
  'tool-name': 'fg-data-emerald-3',
  'tool-target': 'fg-tertiary',
  'syn-keyword': 'fg-data-pink-3',
  'syn-string': 'fg-data-amber-4',
  'syn-number': 'fg-data-lilac-4',
  'syn-comment': 'fg-tertiary',
  'syn-function': 'fg-data-emerald-3',
  'syn-type': 'fg-data-sky-3',
  'syn-property': 'fg-data-sky-4',
  'syn-variable': 'fg-data-orange-3',
  'syn-tag': 'fg-data-pink-3',
  'syn-attr': 'fg-data-emerald-4',
  'syn-meta': 'fg-data-lilac-3',
  'syn-added': 'fg-data-emerald-3',
  'syn-removed': 'fg-data-pink-3',
}

const orbit = theme('default', 'Orbit', orbitLight, orbitDark)
const paper = theme('paper', 'Paper', paperLight, paperDark)
const dusk = theme('dusk', 'Dusk', duskLight, duskDark)

/**
 * An editor theme's text theme: its own colors on the ground it was made for, Orbit's on the other, so it still
 * suits every color theme.
 */
const editorTheme = ({ id, label, kind, colors }: EditorTextTheme): TextTheme => ({
  id,
  label,
  level: 'text',
  // The ground its own colors are for: the picker offers it only under a color theme of that kind.
  kind,
  data: Object.fromEntries(
    TEXT_VARS.map((name) => {
      const [light, dark] = kind === 'dark' ? [v(orbitLight[name]), colors[name]] : [colors[name], v(orbitDark[name])]
      return [textVar(name), `light-dark(${light}, ${dark})`]
    }),
  ),
})

/** The built-in text themes, Orbit (the default) first, then one per editor color theme, in the color picker's order. */
export const TEXT_THEMES: readonly TextTheme[] = [orbit, paper, dusk, ...EDITOR_TEXT.map(editorTheme)]

/** Registers the text level and its themes with the theme core; the Appearance section then offers them. */
export function register(): void {
  registerThemes(TEXT_THEMES)
  registerLevel<Record<string, string>>({
    level: 'text',
    label: 'Text',
    defaultId: orbit.id,
    // A theme file may set only some variables; the rest keep Orbit's, so nothing in the viewer or the prompt box goes uncolored.
    apply: (def) => applyVars('text', { ...orbit.data, ...def.data }),
  })
}
