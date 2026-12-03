import dsTokens from '@orbit/design-system/tokens.css?raw'
import type { ColorTheme } from '.'

/** Every custom property a stylesheet declares at the start of a line, by name. */
export const declaredVars = (css: string): Record<string, string> =>
  Object.fromEntries([...css.matchAll(/^\s*(--[\w-]+)\s*:\s*([^;]+);/gm)].map((m) => [m[1], m[2].trim()]))

/**
 * The design system's own light color tokens (fg, bg, border colors; not its border radii or widths), read from its
 * tokens file so they never drift.
 */
const designSystemColors = (css: string) =>
  Object.fromEntries(Object.entries(declaredVars(css)).filter(([name]) => /^--(fg|bg|border)-/.test(name) && !/^--border-(radius|width)/.test(name)))

/**
 * The highlights a hovered, open or selected control or menu row lays under its label. Orbit draws them at half the
 * design system's strength, so every tier of text keeps 4.5:1 on them in every color theme (colorThemes.test.ts): the
 * dark themes through theme.css's --cx-hover and --cx-press, the light ones here.
 */
export const HIGHLIGHTS = [
  '--bg-interactive-ghost-hover',
  '--bg-interactive-ghost-focus',
  '--bg-interactive-ghost-light-hover',
  '--bg-interactive-ghost-light-focus',
  '--bg-interactive-ghost-light-selected',
  '--bg-interactive-tertiary-hover',
  '--bg-interactive-tertiary-focus',
] as const

/** A design-system rgba() color at half its alpha; anything else fails loudly, so no highlight stays at full strength. */
function halfAlpha(name: string, color = ''): string {
  const rgba = /^(rgba\(.+,\s*)([\d.]+)\)$/.exec(color)
  if (!rgba) throw new Error(`Highlight ${name} is not an rgba() color in the design system: ${color}`)
  return `${rgba[1]}${Number(rgba[2]) / 2})`
}

const dsColors = designSystemColors(dsTokens)

/**
 * Light: the design system as it ships, under Orbit's dark layer. Its semantic tokens go back to their own values, its
 * highlights at half strength; Orbit's tokens for status and the tooltip take light values built from them.
 */
export const light: ColorTheme = {
  id: 'light',
  label: 'Light',
  level: 'color',
  kind: 'light',
  data: {
    ...dsColors,
    ...Object.fromEntries(HIGHLIGHTS.map((name) => [name, halfAlpha(name, dsColors[name])])),
    '--status-working': 'var(--fg-accent-blue)',
    '--status-needs-you': 'var(--fg-system-warning)',
    '--status-ready-to-review': 'var(--fg-system-success)',
    '--status-recent': 'var(--fg-system-success)',
    '--status-ready': 'var(--fg-tertiary)',
    // The design system's light tooltip: an inverse block.
    '--tooltip-bg': 'var(--bg-accent-strong-black)',
    '--tooltip-fg': 'var(--fg-inverse-primary)',
    '--tooltip-border': 'var(--bg-accent-strong-black)',
    '--tag-outline-border': 'var(--border-interactive-secondary-enabled)',
  },
}
