import type { ITheme } from '@xterm/xterm'
import { activeTheme, colorBytes } from '../theme/core'

/**
 * The terminal's colors from Orbit's color theme: its ground, text and selection from the theme's tokens, and an ANSI
 * palette for that ground (xterm's default one is for dark grounds: its white and yellow vanish on a light one).
 */

/** ANSI colors legible on a dark ground. */
const DARK_ANSI = {
  black: '#1e1e1e',
  red: '#f47067',
  green: '#57ab5a',
  yellow: '#c69026',
  blue: '#539bf5',
  magenta: '#b083f0',
  cyan: '#39c5cf',
  white: '#d1d7e0',
  brightBlack: '#636e7b',
  brightRed: '#ff938a',
  brightGreen: '#6bc46d',
  brightYellow: '#daaa3f',
  brightBlue: '#6cb6ff',
  brightMagenta: '#dcbdfb',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
}

/** ANSI colors legible on a light ground. */
const LIGHT_ANSI = {
  black: '#24292f',
  red: '#cf222e',
  green: '#116329',
  yellow: '#7d4e00',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#1a7f37',
  brightYellow: '#633c01',
  brightBlue: '#218bff',
  brightMagenta: '#a475f9',
  brightCyan: '#3192aa',
  brightWhite: '#8c959f',
}

let probe: HTMLSpanElement | null = null

/** A CSS color (a token, a color-mix) as `#rrggbb`, as xterm takes it; null where the page cannot draw. */
function resolveColor(css: string): string | null {
  if (!probe) {
    probe = document.createElement('span')
    probe.style.display = 'none'
  }
  if (!probe.isConnected) document.body.appendChild(probe)
  probe.style.color = css
  const bytes = colorBytes(getComputedStyle(probe).color)
  return bytes ? `#${bytes.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}` : null
}

/** The terminal theme for Orbit's color theme as the page shows it now. */
export function terminalTheme(): ITheme {
  const light = activeTheme('color')?.kind === 'light'
  const color = (css: string, fallback: string) => resolveColor(css) ?? fallback
  const background = color('var(--bg-base)', light ? '#ffffff' : '#141414')
  const foreground = color('var(--fg-primary)', light ? '#1f1f1f' : '#ededed')
  return {
    ...(light ? LIGHT_ANSI : DARK_ANSI),
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    // Opaque, mixed into the ground, so the selected text stays legible.
    selectionBackground: color('color-mix(in srgb, var(--fg-accent-blue) 30%, var(--bg-base))', light ? '#b6d6fd' : '#264f78'),
  }
}
