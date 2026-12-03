import type { ColorTheme } from '.'

/**
 * A blue-gray dark, after the code editors' dark themes. theme.css builds every semantic token from its Codex
 * palette, so this only swaps that palette: cooler grays, a softer blue. Text on the base and card grays stays
 * above 4.5:1 (tests/renderer/colorThemes.test.ts).
 */
export const slate: ColorTheme = {
  id: 'slate',
  label: 'Slate',
  level: 'color',
  kind: 'dark',
  data: {
    '--cx-gray-1000': '#111318',
    '--cx-gray-900': '#1b1e24',
    '--cx-gray-800': '#23272e',
    '--cx-gray-750': '#2c313a',
    '--cx-gray-500': '#5c6370',
    '--cx-gray-150': '#d7dae0',
    '--cx-text-secondary': 'rgba(215, 222, 235, 0.72)',
    '--cx-text-tertiary': 'rgba(215, 222, 235, 0.59)', // rgba(215, 222, 235, 0.58), moved to 4.5:1
    '--cx-text-disabled': 'rgba(215, 222, 235, 0.28)',
    '--cx-border-light': 'rgba(200, 215, 240, 0.05)',
    '--cx-border': 'rgba(200, 215, 240, 0.09)',
    '--cx-border-heavy': 'rgba(200, 215, 240, 0.17)',
    '--cx-border-hover': 'rgba(200, 215, 240, 0.3)',
    '--cx-hover': 'rgba(200, 215, 240, 0.03)',
    '--cx-press': 'rgba(200, 215, 240, 0.05)',
    '--cx-blue-300': '#6cb6ff',
    '--cx-blue-400': '#4493f8',
    '--cx-blue-900': '#132a4a',
  },
}
