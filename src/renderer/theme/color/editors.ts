import type { ColorTheme } from '.'
import { light } from './light'

/**
 * Color themes after the most installed VS Code and Cursor editor themes, colors only, from each theme's published
 * palette (source and license on each). A dark one swaps theme.css's Codex palette as Slate does, plus status and
 * accent tokens; a light one lays its surfaces, text, borders and accents over Light. A color that missed 4.5:1 as
 * text (3:1 for a fill under a white label) on its theme's base and card surfaces keeps its hue and saturation with
 * its lightness moved just far enough, and says what it was (tests/renderer/colorThemes.test.ts checks every one).
 */
const dark = (id: string, label: string, data: Record<string, string>): ColorTheme => ({ id, label, level: 'color', kind: 'dark', data })
const lightOver = (id: string, label: string, data: Record<string, string>): ColorTheme => ({
  id,
  label,
  level: 'color',
  kind: 'light',
  data: { ...light.data, ...data },
})

/** Cursor Dark, Cursor 3.32.24 bundled extensions/theme-cursor/themes/cursor-dark-color-theme.json (no published license). */
export const cursorDark = dark('cursor-dark', 'Cursor Dark', {
  '--cx-gray-1000': '#141414',
  '--cx-gray-900': '#191919',
  '--cx-gray-800': '#1f1f1f',
  '--cx-gray-750': '#2a2a2a',
  '--cx-gray-500': '#686868',
  '--cx-gray-150': '#f5f5f5',
  '--cx-text-secondary': 'rgba(245, 245, 245, 0.8)',
  '--cx-text-tertiary': 'rgba(245, 245, 245, 0.64)',
  '--cx-text-disabled': 'rgba(245, 245, 245, 0.3)',
  '--cx-border-light': 'rgba(245, 245, 245, 0.05)',
  '--cx-border': 'rgba(245, 245, 245, 0.1)',
  '--cx-border-heavy': 'rgba(245, 245, 245, 0.18)',
  '--cx-border-hover': 'rgba(245, 245, 245, 0.3)',
  '--cx-hover': 'rgba(245, 245, 245, 0.03)',
  '--cx-press': 'rgba(245, 245, 245, 0.05)',
  '--cx-blue-300': '#8fbfff',
  '--cx-blue-400': '#1372da',
  '--cx-blue-900': '#333e4c',
  '--cx-green-300': '#73d697',
  '--cx-green-400': '#0d9a57',
  '--cx-green-900': '#2d4335',
  '--cx-orange-300': '#ff8750',
  '--cx-orange-400': '#ff8750',
  '--cx-orange-900': '#4c3125',
  '--cx-red-300': '#ff7f7a',
  '--cx-red-400': '#ff5c5c',
  '--cx-red-900': '#4c2f2e',
  '--status-needs-you': '#f9b25a',
  '--status-ready': '#9d9d9d',
  '--fg-accent-lilac': '#ad90ff',
  '--fg-accent-pink': '#ff6cac',
  '--bg-accent-lilac': '#3a334c',
  '--bg-accent-pink': '#4c2b39',
  '--bg-accent-strong-lilac': '#ad90ff',
  '--bg-accent-strong-pink': '#ff6cac',
})

/** GitHub Dark Default, primer/github-vscode-theme (MIT), published as github-dark-default.json (shikijs tm-themes). */
export const githubDark = dark('github-dark', 'GitHub Dark', {
  '--cx-gray-1000': '#010409',
  '--cx-gray-900': '#0d1117',
  '--cx-gray-800': '#161b22',
  '--cx-gray-750': '#21262d',
  '--cx-gray-500': '#6e7681',
  '--cx-gray-150': '#e6edf3',
  '--cx-text-secondary': 'rgba(230, 237, 243, 0.8)',
  '--cx-text-tertiary': 'rgba(230, 237, 243, 0.64)',
  '--cx-text-disabled': 'rgba(230, 237, 243, 0.3)',
  '--cx-border-light': 'rgba(230, 237, 243, 0.05)',
  '--cx-border': 'rgba(230, 237, 243, 0.1)',
  '--cx-border-heavy': 'rgba(230, 237, 243, 0.18)',
  '--cx-border-hover': 'rgba(230, 237, 243, 0.3)',
  '--cx-hover': 'rgba(230, 237, 243, 0.03)',
  '--cx-press': 'rgba(230, 237, 243, 0.05)',
  '--cx-blue-300': '#58a6ff',
  '--cx-blue-400': '#1f6feb',
  '--cx-blue-900': '#1e324a',
  '--cx-green-300': '#3fb950',
  '--cx-green-400': '#238636',
  '--cx-green-900': '#183624',
  '--cx-orange-300': '#ffa657',
  '--cx-orange-400': '#ffa657',
  '--cx-orange-900': '#423225',
  '--cx-red-300': '#ff7b72',
  '--cx-red-400': '#da3633',
  '--cx-red-900': '#42282b',
  '--status-needs-you': '#d29922',
  '--status-ready': '#8b949e',
  '--fg-accent-lilac': '#d2a8ff',
  '--fg-accent-pink': '#ffa198',
  '--bg-accent-lilac': '#38324a',
  '--bg-accent-pink': '#423133',
  '--bg-accent-strong-lilac': '#d2a8ff',
  '--bg-accent-strong-pink': '#ffa198',
})

/** One Dark Pro, Binaryify/OneDark-Pro (MIT) themes/OneDark-Pro.json. */
export const oneDarkPro = dark('one-dark-pro', 'One Dark Pro', {
  '--cx-gray-1000': '#21252b',
  '--cx-gray-900': '#282c34',
  '--cx-gray-800': '#2c313a',
  '--cx-gray-750': '#3e4452',
  '--cx-gray-500': '#5c6370',
  '--cx-gray-150': '#abb2bf',
  '--cx-text-secondary': 'rgba(171, 178, 191, 0.9)',
  '--cx-text-tertiary': 'rgba(171, 178, 191, 0.86)', // rgba(171, 178, 191, 0.64), moved to 4.5:1
  '--cx-text-disabled': 'rgba(171, 178, 191, 0.3)',
  '--cx-border-light': 'rgba(171, 178, 191, 0.05)',
  '--cx-border': 'rgba(171, 178, 191, 0.1)',
  '--cx-border-heavy': 'rgba(171, 178, 191, 0.18)',
  '--cx-border-hover': 'rgba(171, 178, 191, 0.3)',
  '--cx-hover': 'rgba(171, 178, 191, 0.03)',
  '--cx-press': 'rgba(171, 178, 191, 0.05)',
  '--cx-blue-300': '#61afef',
  '--cx-blue-400': '#4aa5f0',
  '--cx-blue-900': '#35495d',
  '--cx-green-300': '#98c379',
  '--cx-green-400': '#8cc265',
  '--cx-green-900': '#414d43',
  '--cx-orange-300': '#d19a66',
  '--cx-orange-400': '#d19a66',
  '--cx-orange-900': '#4d443f',
  '--cx-red-300': '#e37981',
  '--cx-red-400': '#e05561',
  '--cx-red-900': '#503a42',
  '--status-needs-you': '#e5c07b',
  '--status-ready': '#9398a0', // #7f848e, moved to 4.5:1
  '--fg-accent-lilac': '#c77ade', // #c678dd, moved to 4.5:1
  '--fg-accent-pink': '#ca79e3', // #c162de, moved to 4.5:1
  '--bg-accent-lilac': '#4b3d59',
  '--bg-accent-pink': '#4a3859',
  '--bg-accent-strong-lilac': '#c678dd',
  '--bg-accent-strong-pink': '#c162de',
})

/** Dracula, dracula/visual-studio-code (MIT) src/dracula.yml. */
export const dracula = dark('dracula', 'Dracula', {
  '--cx-gray-1000': '#191a21',
  '--cx-gray-900': '#282a36',
  '--cx-gray-800': '#343746',
  '--cx-gray-750': '#44475a',
  '--cx-gray-500': '#6272a4',
  '--cx-gray-150': '#f8f8f2',
  '--cx-text-secondary': 'rgba(248, 248, 242, 0.8)',
  '--cx-text-tertiary': 'rgba(248, 248, 242, 0.64)',
  '--cx-text-disabled': 'rgba(248, 248, 242, 0.3)',
  '--cx-border-light': 'rgba(248, 248, 242, 0.05)',
  '--cx-border': 'rgba(248, 248, 242, 0.1)',
  '--cx-border-heavy': 'rgba(248, 248, 242, 0.18)',
  '--cx-border-hover': 'rgba(248, 248, 242, 0.3)',
  '--cx-hover': 'rgba(248, 248, 242, 0.03)',
  '--cx-press': 'rgba(248, 248, 242, 0.05)',
  '--cx-blue-300': '#bd93f9',
  '--cx-blue-400': '#bd93f9',
  '--cx-blue-900': '#494161',
  '--cx-green-300': '#50fa7b',
  '--cx-green-400': '#50fa7b',
  '--cx-green-900': '#315845',
  '--cx-orange-300': '#ffb86c',
  '--cx-orange-400': '#ffb86c',
  '--cx-orange-900': '#574942',
  '--cx-red-300': '#ff7676',
  '--cx-red-400': '#ff5555',
  '--cx-red-900': '#57333d',
  '--status-needs-you': '#f1fa8c',
  '--status-ready': '#96a0c2', // #6272a4, moved to 4.5:1
  '--fg-accent-lilac': '#bd93f9',
  '--fg-accent-pink': '#ff79c6',
  '--bg-accent-lilac': '#494161',
  '--bg-accent-pink': '#573b56',
  '--bg-accent-strong-lilac': '#bd93f9',
  '--bg-accent-strong-pink': '#ff79c6',
})

/** Night Owl, sdras/night-owl-vscode-theme (MIT) themes/Night Owl-color-theme.json. */
export const nightOwl = dark('night-owl', 'Night Owl', {
  '--cx-gray-1000': '#021320',
  '--cx-gray-900': '#011627',
  '--cx-gray-800': '#0b253a',
  '--cx-gray-750': '#122d42',
  '--cx-gray-500': '#5f7e97',
  '--cx-gray-150': '#d6deeb',
  '--cx-text-secondary': 'rgba(214, 222, 235, 0.8)',
  '--cx-text-tertiary': 'rgba(214, 222, 235, 0.64)',
  '--cx-text-disabled': 'rgba(214, 222, 235, 0.3)',
  '--cx-border-light': 'rgba(214, 222, 235, 0.05)',
  '--cx-border': 'rgba(214, 222, 235, 0.1)',
  '--cx-border-heavy': 'rgba(214, 222, 235, 0.18)',
  '--cx-border-hover': 'rgba(214, 222, 235, 0.3)',
  '--cx-hover': 'rgba(214, 222, 235, 0.03)',
  '--cx-press': 'rgba(214, 222, 235, 0.05)',
  '--cx-blue-300': '#82aaff',
  '--cx-blue-400': '#7e57c2',
  '--cx-blue-900': '#1d3757',
  '--cx-green-300': '#22da6e',
  '--cx-green-400': '#22da6e',
  '--cx-green-900': '#084137',
  '--cx-orange-300': '#f78c6c',
  '--cx-orange-400': '#f78c6c',
  '--cx-orange-900': '#373036',
  '--cx-red-300': '#ef5552',
  '--cx-red-400': '#ef5350',
  '--cx-red-900': '#352330',
  '--status-needs-you': '#ffeb95',
  '--status-ready': '#778e8e', // #637777, moved to 4.5:1
  '--fg-accent-lilac': '#c792ea',
  '--fg-accent-pink': '#ff869a',
  '--bg-accent-lilac': '#2d3152',
  '--bg-accent-pink': '#392f40',
  '--bg-accent-strong-lilac': '#c792ea',
  '--bg-accent-strong-pink': '#ff869a',
})

/** Tokyo Night, enkia/tokyo-night-vscode-theme (MIT) themes/tokyo-night-color-theme.json. */
export const tokyoNight = dark('tokyo-night', 'Tokyo Night', {
  '--cx-gray-1000': '#16161e',
  '--cx-gray-900': '#1a1b26',
  '--cx-gray-800': '#202330',
  '--cx-gray-750': '#292e42',
  '--cx-gray-500': '#545c7e',
  '--cx-gray-150': '#a9b1d6',
  '--cx-text-secondary': 'rgba(169, 177, 214, 0.82)',
  '--cx-text-tertiary': 'rgba(169, 177, 214, 0.76)', // rgba(169, 177, 214, 0.64), moved to 4.5:1
  '--cx-text-disabled': 'rgba(169, 177, 214, 0.3)',
  '--cx-border-light': 'rgba(169, 177, 214, 0.05)',
  '--cx-border': 'rgba(169, 177, 214, 0.1)',
  '--cx-border-heavy': 'rgba(169, 177, 214, 0.18)',
  '--cx-border-hover': 'rgba(169, 177, 214, 0.3)',
  '--cx-hover': 'rgba(169, 177, 214, 0.03)',
  '--cx-press': 'rgba(169, 177, 214, 0.05)',
  '--cx-blue-300': '#7aa2f7',
  '--cx-blue-400': '#3d59a1',
  '--cx-blue-900': '#2f3954',
  '--cx-green-300': '#9ece6a',
  '--cx-green-400': '#73daca',
  '--cx-green-900': '#374235',
  '--cx-orange-300': '#ff9e64',
  '--cx-orange-400': '#ff9e64',
  '--cx-orange-900': '#4c3834',
  '--cx-red-300': '#f7768e',
  '--cx-red-400': '#db4b4b',
  '--cx-red-900': '#4b2f3d',
  '--status-needs-you': '#e0af68',
  '--status-ready': '#8189ab', // #545c7e, moved to 4.5:1
  '--fg-accent-lilac': '#bb9af7',
  '--fg-accent-pink': '#f7768e',
  '--bg-accent-lilac': '#3d3754',
  '--bg-accent-pink': '#4b2f3d',
  '--bg-accent-strong-lilac': '#bb9af7',
  '--bg-accent-strong-pink': '#f7768e',
})

/** Catppuccin Mocha, catppuccin/palette (MIT) palette.json, mapped as catppuccin/vscode does. */
export const catppuccinMocha = dark('catppuccin-mocha', 'Catppuccin Mocha', {
  '--cx-gray-1000': '#11111b',
  '--cx-gray-900': '#1e1e2e',
  '--cx-gray-800': '#313244',
  '--cx-gray-750': '#45475a',
  '--cx-gray-500': '#6c7086',
  '--cx-gray-150': '#cdd6f4',
  '--cx-text-secondary': 'rgba(205, 214, 244, 0.8)',
  '--cx-text-tertiary': 'rgba(205, 214, 244, 0.68)', // rgba(205, 214, 244, 0.64), moved to 4.5:1
  '--cx-text-disabled': 'rgba(205, 214, 244, 0.3)',
  '--cx-border-light': 'rgba(205, 214, 244, 0.05)',
  '--cx-border': 'rgba(205, 214, 244, 0.1)',
  '--cx-border-heavy': 'rgba(205, 214, 244, 0.18)',
  '--cx-border-hover': 'rgba(205, 214, 244, 0.3)',
  '--cx-hover': 'rgba(205, 214, 244, 0.03)',
  '--cx-press': 'rgba(205, 214, 244, 0.05)',
  '--cx-blue-300': '#89b4fa',
  '--cx-blue-400': '#89b4fa',
  '--cx-blue-900': '#363f5b',
  '--cx-green-300': '#a6e3a1',
  '--cx-green-400': '#a6e3a1',
  '--cx-green-900': '#3c4947',
  '--cx-orange-300': '#fab387',
  '--cx-orange-400': '#fab387',
  '--cx-orange-900': '#4e3f42',
  '--cx-red-300': '#f38ba8',
  '--cx-red-400': '#ef668c',
  '--cx-red-900': '#4d3649',
  '--status-needs-you': '#f9e2af',
  '--status-ready': '#969aae', // #7f849c, moved to 4.5:1
  '--fg-accent-lilac': '#cba6f7',
  '--fg-accent-pink': '#f5c2e7',
  '--bg-accent-lilac': '#443c5a',
  '--bg-accent-pink': '#4d4257',
  '--bg-accent-strong-lilac': '#cba6f7',
  '--bg-accent-strong-pink': '#f5c2e7',
})

/** Nord, nordtheme/visual-studio-code (MIT) themes/nord-color-theme.json. */
export const nord = dark('nord', 'Nord', {
  '--cx-gray-1000': '#2e3440',
  '--cx-gray-900': '#2e3440',
  '--cx-gray-800': '#3b4252',
  '--cx-gray-750': '#434c5e',
  '--cx-gray-500': '#4c566a',
  '--cx-gray-150': '#d8dee9',
  '--cx-text-secondary': 'rgba(216, 222, 233, 0.8)',
  '--cx-text-tertiary': 'rgba(216, 222, 233, 0.75)', // rgba(216, 222, 233, 0.64), moved to 4.5:1
  '--cx-text-disabled': 'rgba(216, 222, 233, 0.3)',
  '--cx-border-light': 'rgba(216, 222, 233, 0.05)',
  '--cx-border': 'rgba(216, 222, 233, 0.1)',
  '--cx-border-heavy': 'rgba(216, 222, 233, 0.18)',
  '--cx-border-hover': 'rgba(216, 222, 233, 0.3)',
  '--cx-hover': 'rgba(216, 222, 233, 0.03)',
  '--cx-press': 'rgba(216, 222, 233, 0.05)',
  '--cx-blue-300': '#88c0d0',
  '--cx-blue-400': '#5e81ac',
  '--cx-blue-900': '#425360',
  '--cx-green-300': '#a3be8c',
  '--cx-green-400': '#a3be8c',
  '--cx-green-900': '#485251',
  '--cx-orange-300': '#daa18f',
  '--cx-orange-400': '#d08770',
  '--cx-orange-900': '#52464b',
  '--cx-red-300': '#d89fa4',
  '--cx-red-400': '#bf616a',
  '--cx-red-900': '#4e3e49',
  '--status-needs-you': '#ebcb8b',
  '--status-ready': '#a6afc0', // #616e88, moved to 4.5:1
  '--fg-accent-lilac': '#c3a5be', // #b48ead, moved to 4.5:1
  '--fg-accent-pink': '#c3a5be', // #b48ead, moved to 4.5:1
  '--bg-accent-lilac': '#4b4858',
  '--bg-accent-pink': '#4b4858',
  '--bg-accent-strong-lilac': '#b48ead',
  '--bg-accent-strong-pink': '#b48ead',
})

/** Solarized Dark, microsoft/vscode (MIT) extensions/theme-solarized-dark. */
export const solarizedDark = dark('solarized-dark', 'Solarized Dark', {
  '--cx-gray-1000': '#00212b',
  '--cx-gray-900': '#002b36',
  '--cx-gray-800': '#073642',
  '--cx-gray-750': '#003847',
  '--cx-gray-500': '#586e75',
  '--cx-gray-150': '#93a1a1',
  '--cx-text-secondary': 'rgba(147, 161, 161, 1)',
  '--cx-text-tertiary': 'rgba(147, 161, 161, 1)', // rgba(147, 161, 161, 0.64), moved to 4.5:1
  '--cx-text-disabled': 'rgba(147, 161, 161, 0.3)',
  '--cx-border-light': 'rgba(147, 161, 161, 0.05)',
  '--cx-border': 'rgba(147, 161, 161, 0.1)',
  '--cx-border-heavy': 'rgba(147, 161, 161, 0.18)',
  '--cx-border-hover': 'rgba(147, 161, 161, 0.3)',
  '--cx-hover': 'rgba(147, 161, 161, 0.03)',
  '--cx-press': 'rgba(147, 161, 161, 0.05)',
  '--cx-blue-300': '#48a0de',
  '--cx-blue-400': '#268bd2',
  '--cx-blue-900': '#084058',
  '--cx-green-300': '#8ea300',
  '--cx-green-400': '#859900',
  '--cx-green-900': '#1d432a',
  '--cx-orange-300': '#eb794a',
  '--cx-orange-400': '#cb4b16',
  '--cx-orange-900': '#2d322f',
  '--cx-red-300': '#e87775',
  '--cx-red-400': '#dc322f',
  '--cx-red-900': '#302d34',
  '--status-needs-you': '#c29300', // #b58900, moved to 4.5:1
  '--status-ready': '#859ca3', // #586e75, moved to 4.5:1
  '--fg-accent-lilac': '#9094d3', // #6c71c4, moved to 4.5:1
  '--fg-accent-pink': '#e175a9', // #d33682, moved to 4.5:1
  '--bg-accent-lilac': '#183a55',
  '--bg-accent-pink': '#2e2d47',
  '--bg-accent-strong-lilac': '#6c71c4',
  '--bg-accent-strong-pink': '#d33682',
})

/** Ayu Light, ayu-theme/vscode-ayu (MIT) ayu-light.json. */
export const ayuLight = lightOver('ayu-light', 'Ayu Light', {
  '--bg-base': '#fcfcfc',
  '--bg-elevation-1': '#f8f9fa',
  '--fg-primary': '#5c6166',
  '--fg-secondary': 'rgba(92, 97, 102, 0.98)',
  '--fg-tertiary': 'rgba(92, 97, 102, 0.94)', // rgba(92, 97, 102, 0.72), moved to 4.5:1
  '--fg-placeholder': 'rgba(92, 97, 102, 0.56)',
  '--fg-disabled': 'rgba(92, 97, 102, 0.3)',
  '--fg-accent-blue': '#1479ad',
  '--fg-system-success': '#47802c', // #6cbf43, moved to 4.5:1
  '--fg-system-warning': '#a56409', // #f29718, moved to 4.5:1
  '--fg-system-destructive': '#e31818', // #f07171, moved to 4.5:1
  '--fg-accent-lilac': '#8d5bc0', // #a37acc, moved to 4.5:1
  '--fg-accent-pink': '#e6001a', // #ff7383, moved to 4.5:1
  '--border-primary': 'rgba(107, 125, 143, 0.2)',
  '--border-cards': 'rgba(107, 125, 143, 0.2)',
  '--border-divider': 'rgba(107, 125, 143, 0.2)',
  '--border-interactive-secondary-focus': '#22a4e6',
  '--border-interactive-secondary-selected': '#22a4e6',
  '--border-input-controls-primary-focus': '#22a4e6',
  '--border-input-controls-primary-selected': '#22a4e6',
  '--bg-interactive-primary-hover': '#1479ad',
  '--bg-interactive-primary-focus': '#1479ad',
  '--bg-interactive-primary-selected': '#1479ad',
  '--status-ready': '#717377', // #adaeb1, moved to 4.5:1
})

/** Catppuccin Latte, catppuccin/palette (MIT) palette.json, mapped as catppuccin/vscode does. */
export const catppuccinLatte = lightOver('catppuccin-latte', 'Catppuccin Latte', {
  '--bg-base': '#eff1f5',
  '--bg-elevation-1': '#e6e9ef',
  '--fg-primary': '#4c4f69',
  '--fg-secondary': 'rgba(76, 79, 105, 0.94)',
  '--fg-tertiary': 'rgba(76, 79, 105, 0.89)', // rgba(76, 79, 105, 0.72), moved to 4.5:1
  '--fg-placeholder': 'rgba(76, 79, 105, 0.56)',
  '--fg-disabled': 'rgba(76, 79, 105, 0.3)',
  '--fg-accent-blue': '#0d5af4',
  '--fg-system-success': '#307820', // #40a02b, moved to 4.5:1
  '--fg-system-warning': '#925d13', // #df8e1d, moved to 4.5:1
  '--fg-system-destructive': '#d00f38', // #d20f39, moved to 4.5:1
  '--fg-accent-lilac': '#8737ef', // #8839ef, moved to 4.5:1
  '--fg-accent-pink': '#be1d93', // #ea76cb, moved to 4.5:1
  '--border-primary': '#ccd0da',
  '--border-cards': '#ccd0da',
  '--border-divider': '#ccd0da',
  '--border-interactive-secondary-focus': '#1e66f5',
  '--border-interactive-secondary-selected': '#1e66f5',
  '--border-input-controls-primary-focus': '#1e66f5',
  '--border-input-controls-primary-selected': '#1e66f5',
  '--bg-interactive-primary-hover': '#0d5af4',
  '--bg-interactive-primary-focus': '#0d5af4',
  '--bg-interactive-primary-selected': '#0d5af4',
  '--status-ready': '#65677a', // #7c7f93, moved to 4.5:1
})

/** Atom One Light, akamud/vscode-theme-onelight (MIT) themes/OneLight.json. */
export const atomOneLight = lightOver('atom-one-light', 'Atom One Light', {
  '--bg-base': '#fafafa',
  '--bg-elevation-1': '#eaeaeb',
  '--fg-primary': '#383a42',
  '--fg-secondary': 'rgba(56, 58, 66, 0.86)',
  '--fg-tertiary': 'rgba(56, 58, 66, 0.76)', // rgba(56, 58, 66, 0.72), moved to 4.5:1
  '--fg-placeholder': 'rgba(56, 58, 66, 0.56)',
  '--fg-disabled': 'rgba(56, 58, 66, 0.3)',
  '--fg-accent-blue': '#1a5def',
  '--fg-system-success': '#3b763a', // #50a14f, moved to 4.5:1
  '--fg-system-warning': '#8e6101', // #c18401, moved to 4.5:1
  '--fg-system-destructive': '#c82c1e', // #e45649, moved to 4.5:1
  '--fg-accent-lilac': '#a626a4',
  '--fg-accent-pink': '#ca1243',
  '--border-primary': '#dbdbdc',
  '--border-cards': '#dbdbdc',
  '--border-divider': '#dbdbdc',
  '--border-interactive-secondary-focus': '#4078f2',
  '--border-interactive-secondary-selected': '#4078f2',
  '--border-input-controls-primary-focus': '#4078f2',
  '--border-input-controls-primary-selected': '#4078f2',
  '--bg-interactive-primary-hover': '#1a5def',
  '--bg-interactive-primary-focus': '#1a5def',
  '--bg-interactive-primary-selected': '#1a5def',
  '--status-ready': '#676870', // #a0a1a7, moved to 4.5:1
})

/** Solarized Light, microsoft/vscode (MIT) extensions/theme-solarized-light. */
export const solarizedLight = lightOver('solarized-light', 'Solarized Light', {
  '--bg-base': '#fdf6e3',
  '--bg-elevation-1': '#eee8d5',
  '--fg-primary': '#50636a', // #566b72, moved to 4.5:1
  '--fg-secondary': 'rgba(80, 99, 106, 1)',
  '--fg-tertiary': 'rgba(80, 99, 106, 1)', // rgba(86, 107, 114, 0.72), moved to 4.5:1
  '--fg-placeholder': 'rgba(80, 99, 106, 0.56)',
  '--fg-disabled': 'rgba(80, 99, 106, 0.3)',
  '--fg-accent-blue': '#1e6da5',
  '--fg-system-success': '#5f6e00', // #859900, moved to 4.5:1
  '--fg-system-warning': '#826200', // #b58900, moved to 4.5:1
  '--fg-system-destructive': '#ca2522', // #dc322f, moved to 4.5:1
  '--fg-accent-lilac': '#5a5fbd', // #6c71c4, moved to 4.5:1
  '--fg-accent-pink': '#be2a72', // #d33682, moved to 4.5:1
  '--border-primary': '#ddd6c1',
  '--border-cards': '#ddd6c1',
  '--border-divider': '#ddd6c1',
  '--border-interactive-secondary-focus': '#268bd2',
  '--border-interactive-secondary-selected': '#268bd2',
  '--border-input-controls-primary-focus': '#268bd2',
  '--border-input-controls-primary-selected': '#268bd2',
  '--bg-interactive-primary-hover': '#1e6da5',
  '--bg-interactive-primary-focus': '#1e6da5',
  '--bg-interactive-primary-selected': '#1e6da5',
  '--status-ready': '#5d6b6b', // #93a1a1, moved to 4.5:1
})

/**
 * Cursor's own defaults first, then by VS Code Marketplace installs; Solarized, built into VS Code, closes each group.
 * Cursor Light and GitHub Light are left out: on Orbit's surfaces they drew the same as Light.
 */
export const EDITOR_DARK: readonly ColorTheme[] = [cursorDark, githubDark, oneDarkPro, dracula, nightOwl, tokyoNight, catppuccinMocha, nord, solarizedDark]
export const EDITOR_LIGHT: readonly ColorTheme[] = [ayuLight, catppuccinLatte, atomOneLight, solarizedLight]
