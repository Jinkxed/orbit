import type { ThemeKind } from '../../../shared/themes'
import type { TextVar } from '../../../shared/textTheme'

/**
 * The text themes of the editor color themes (color/editors.ts), one each by the same id and name: the thread viewer's
 * Markdown and code in the theme's own colors, from its token colors (keywords, strings, numbers, comments, functions,
 * types...) and Markdown scopes. These are the colors for the theme's own ground; on the other ground a theme draws
 * Orbit's (text/index.ts). A color that missed 4.5:1 (3:1 for the quote rule, a line) on its color theme's base and
 * card surfaces keeps its hue with its lightness moved just far enough, and says what it was. Cursor Light and GitHub
 * Light have no color theme of their own (theirs drew the same as Light), so Light is the ground they are checked on.
 */
export interface EditorTextTheme {
  id: string
  label: string
  /** The ground these colors are for. */
  kind: ThemeKind
  colors: Record<TextVar, string>
}

export const EDITOR_TEXT: readonly EditorTextTheme[] = [
  // Cursor Dark, Cursor 3.32.24 bundled extensions/theme-cursor/themes/cursor-dark-color-theme.json (no published license)
  {
    id: 'cursor-dark',
    label: 'Cursor Dark',
    kind: 'dark',
    colors: {
      body: '#f5f5f5',
      heading: '#accfff',
      subheading: '#8fbfff',
      strong: '#ff8750',
      em: '#ad90ff',
      del: '#9d9d9d',
      link: '#8fbfff',
      code: '#73d697',
      'code-block': '#f5f5f5',
      quote: '#bcbcbc',
      'quote-rule': '#696969', // #686868, moved to 3:1
      'list-marker': '#ff9690',
      'table-head': '#f9b25a',
      user: '#5bc6b3',
      'tool-name': '#ff6cac',
      'tool-target': '#9d9d9d',
      'syn-keyword': '#ff9690',
      'syn-string': '#ad90ff',
      'syn-number': '#ffaccb',
      'syn-comment': '#9d9d9d',
      'syn-function': '#ff8750',
      'syn-type': '#accfff',
      'syn-property': '#accfff',
      'syn-variable': '#accfff',
      'syn-tag': '#73d697',
      'syn-attr': '#ded6ff',
      'syn-meta': '#5bc6b3',
      'syn-added': '#73d697',
      'syn-removed': '#ff9690',
    },
  },
  // GitHub Dark Default, primer/github-vscode-theme (MIT), published as github-dark-default.json (shikijs tm-themes)
  {
    id: 'github-dark',
    label: 'GitHub Dark',
    kind: 'dark',
    colors: {
      body: '#e6edf3',
      heading: '#79c0ff',
      subheading: '#d2a8ff',
      strong: '#ffa657',
      em: '#d2a8ff',
      del: '#8b949e',
      link: '#58a6ff',
      code: '#a5d6ff',
      'code-block': '#e6edf3',
      quote: '#7ee787',
      'quote-rule': '#3fb950',
      'list-marker': '#79c0ff',
      'table-head': '#ff7b72',
      user: '#39c5cf',
      'tool-name': '#d29922',
      'tool-target': '#8b949e',
      'syn-keyword': '#ff7b72',
      'syn-string': '#a5d6ff',
      'syn-number': '#79c0ff',
      'syn-comment': '#8b949e',
      'syn-function': '#d2a8ff',
      'syn-type': '#ffa657',
      'syn-property': '#79c0ff',
      'syn-variable': '#ffa657',
      'syn-tag': '#7ee787',
      'syn-attr': '#79c0ff',
      'syn-meta': '#d2a8ff',
      'syn-added': '#7ee787',
      'syn-removed': '#ffa198',
    },
  },
  // One Dark Pro, Binaryify/OneDark-Pro (MIT) themes/OneDark-Pro.json
  {
    id: 'one-dark-pro',
    label: 'One Dark Pro',
    kind: 'dark',
    colors: {
      body: '#abb2bf',
      heading: '#e37981', // #e06c75, moved to 4.5:1
      subheading: '#61afef',
      strong: '#d19a66',
      em: '#c77ade', // #c678dd, moved to 4.5:1
      del: '#9398a0', // #7f848e, moved to 4.5:1
      link: '#61afef',
      code: '#98c379',
      'code-block': '#abb2bf',
      quote: '#9398a0', // #7f848e, moved to 4.5:1
      'quote-rule': '#727b8b', // #5c6370, moved to 3:1
      'list-marker': '#c77ade', // #c678dd, moved to 4.5:1
      'table-head': '#e5c07b',
      user: '#56b6c2',
      'tool-name': '#d1847d', // #be5046, moved to 4.5:1
      'tool-target': '#9398a0', // #7f848e, moved to 4.5:1
      'syn-keyword': '#c77ade', // #c678dd, moved to 4.5:1
      'syn-string': '#98c379',
      'syn-number': '#d19a66',
      'syn-comment': '#9398a0', // #7f848e, moved to 4.5:1
      'syn-function': '#61afef',
      'syn-type': '#e5c07b',
      'syn-property': '#e37981', // #e06c75, moved to 4.5:1
      'syn-variable': '#e37981', // #e06c75, moved to 4.5:1
      'syn-tag': '#e37981', // #e06c75, moved to 4.5:1
      'syn-attr': '#d19a66',
      'syn-meta': '#56b6c2',
      'syn-added': '#98c379',
      'syn-removed': '#e37981', // #e06c75, moved to 4.5:1
    },
  },
  // Dracula, dracula/visual-studio-code (MIT) src/dracula.yml
  {
    id: 'dracula',
    label: 'Dracula',
    kind: 'dark',
    colors: {
      body: '#f8f8f2',
      heading: '#bd93f9',
      subheading: '#ff79c6',
      strong: '#ffb86c',
      em: '#f1fa8c',
      del: '#96a0c2', // #6272a4, moved to 4.5:1
      link: '#8be9fd',
      code: '#50fa7b',
      'code-block': '#f8f8f2',
      quote: '#96a0c2', // #6272a4, moved to 4.5:1
      'quote-rule': '#7280ad', // #6272a4, moved to 3:1
      'list-marker': '#ff79c6',
      'table-head': '#ff79c6',
      user: '#d6acff',
      'tool-name': '#ff7676', // #ff5555, moved to 4.5:1
      'tool-target': '#96a0c2', // #6272a4, moved to 4.5:1
      'syn-keyword': '#ff79c6',
      'syn-string': '#f1fa8c',
      'syn-number': '#bd93f9',
      'syn-comment': '#96a0c2', // #6272a4, moved to 4.5:1
      'syn-function': '#50fa7b',
      'syn-type': '#8be9fd',
      'syn-property': '#8be9fd',
      'syn-variable': '#ffb86c',
      'syn-tag': '#ff79c6',
      'syn-attr': '#50fa7b',
      'syn-meta': '#bd93f9',
      'syn-added': '#50fa7b',
      'syn-removed': '#ff7676', // #ff5555, moved to 4.5:1
    },
  },
  // Night Owl, sdras/night-owl-vscode-theme (MIT) themes/Night Owl-color-theme.json
  {
    id: 'night-owl',
    label: 'Night Owl',
    kind: 'dark',
    colors: {
      body: '#d6deeb',
      heading: '#82b1ff',
      subheading: '#c792ea',
      strong: '#c5e478',
      em: '#c792ea',
      del: '#778e8e', // #637777, moved to 4.5:1
      link: '#ff869a',
      code: '#80cbc4',
      'code-block': '#d6deeb',
      quote: '#8389aa', // #697098, moved to 4.5:1
      'quote-rule': '#5f7e97',
      'list-marker': '#82aaff',
      'table-head': '#ecc48d',
      user: '#7fdbca',
      'tool-name': '#f78c6c',
      'tool-target': '#778e8e', // #637777, moved to 4.5:1
      'syn-keyword': '#c792ea',
      'syn-string': '#ecc48d',
      'syn-number': '#f78c6c',
      'syn-comment': '#778e8e', // #637777, moved to 4.5:1
      'syn-function': '#82aaff',
      'syn-type': '#ffcb8b',
      'syn-property': '#baebe2',
      'syn-variable': '#c5e478',
      'syn-tag': '#caece6',
      'syn-attr': '#c5e478',
      'syn-meta': '#7fdbca',
      'syn-added': '#22da6e',
      'syn-removed': '#ef5552', // #ef5350, moved to 4.5:1
    },
  },
  // Tokyo Night, enkia/tokyo-night-vscode-theme (MIT) themes/tokyo-night-color-theme.json
  {
    id: 'tokyo-night',
    label: 'Tokyo Night',
    kind: 'dark',
    colors: {
      body: '#a9b1d6',
      heading: '#7aa2f7',
      subheading: '#bb9af7',
      strong: '#ff9e64',
      em: '#bb9af7',
      del: '#8189ae', // #51597d, moved to 4.5:1
      link: '#73daca',
      code: '#89ddff',
      'code-block': '#a9b1d6',
      quote: '#9ece6a',
      'quote-rule': '#626c93', // #545c7e, moved to 3:1
      'list-marker': '#7aa2f7',
      'table-head': '#e0af68',
      user: '#7dcfff',
      'tool-name': '#f7768e',
      'tool-target': '#8189ae', // #51597d, moved to 4.5:1
      'syn-keyword': '#bb9af7',
      'syn-string': '#9ece6a',
      'syn-number': '#ff9e64',
      'syn-comment': '#8189ae', // #51597d, moved to 4.5:1
      'syn-function': '#7aa2f7',
      'syn-type': '#2ac3de',
      'syn-property': '#7dcfff',
      'syn-variable': '#c0caf5',
      'syn-tag': '#f7768e',
      'syn-attr': '#bb9af7',
      'syn-meta': '#89ddff',
      'syn-added': '#9ece6a',
      'syn-removed': '#f7768e',
    },
  },
  // Catppuccin Mocha, catppuccin/palette (MIT) palette.json, mapped as catppuccin/vscode does
  {
    id: 'catppuccin-mocha',
    label: 'Catppuccin Mocha',
    kind: 'dark',
    colors: {
      body: '#cdd6f4',
      heading: '#f38ba8',
      subheading: '#fab387',
      strong: '#eba0ac',
      em: '#cba6f7',
      del: '#949ab3', // #9399b2, moved to 4.5:1
      link: '#89b4fa',
      code: '#a6e3a1',
      'code-block': '#cdd6f4',
      quote: '#f5c2e7',
      'quote-rule': '#f5c2e7',
      'list-marker': '#94e2d5',
      'table-head': '#f9e2af',
      user: '#74c7ec',
      'tool-name': '#b4befe',
      'tool-target': '#949ab3', // #9399b2, moved to 4.5:1
      'syn-keyword': '#cba6f7',
      'syn-string': '#a6e3a1',
      'syn-number': '#fab387',
      'syn-comment': '#949ab3', // #9399b2, moved to 4.5:1
      'syn-function': '#89b4fa',
      'syn-type': '#f9e2af',
      'syn-property': '#b4befe',
      'syn-variable': '#eba0ac',
      'syn-tag': '#89b4fa',
      'syn-attr': '#f9e2af',
      'syn-meta': '#fab387',
      'syn-added': '#a6e3a1',
      'syn-removed': '#f38ba8',
    },
  },
  // Nord, nordtheme/visual-studio-code (MIT) themes/nord-color-theme.json
  {
    id: 'nord',
    label: 'Nord',
    kind: 'dark',
    colors: {
      body: '#d8dee9',
      heading: '#8fbcbb',
      subheading: '#97b2cc', // #81a1c1, moved to 4.5:1
      strong: '#daa18f', // #d08770, moved to 4.5:1
      em: '#c3a5be', // #b48ead, moved to 4.5:1
      del: '#a6afc0', // #616e88, moved to 4.5:1
      link: '#88c0d0',
      code: '#a3be8c',
      'code-block': '#d8dee9',
      quote: '#a6afc0', // #616e88, moved to 4.5:1
      'quote-rule': '#818da5', // #4c566a, moved to 3:1
      'list-marker': '#97b2cc', // #81a1c1, moved to 4.5:1
      'table-head': '#ebcb8b',
      user: '#9bb0cb', // #5e81ac, moved to 4.5:1
      'tool-name': '#d89fa4', // #bf616a, moved to 4.5:1
      'tool-target': '#a6afc0', // #616e88, moved to 4.5:1
      'syn-keyword': '#97b2cc', // #81a1c1, moved to 4.5:1
      'syn-string': '#a3be8c',
      'syn-number': '#c3a5be', // #b48ead, moved to 4.5:1
      'syn-comment': '#a6afc0', // #616e88, moved to 4.5:1
      'syn-function': '#88c0d0',
      'syn-type': '#8fbcbb',
      'syn-property': '#8fbcbb',
      'syn-variable': '#d8dee9',
      'syn-tag': '#97b2cc', // #81a1c1, moved to 4.5:1
      'syn-attr': '#8fbcbb',
      'syn-meta': '#daa18f', // #d08770, moved to 4.5:1
      'syn-added': '#a3be8c',
      'syn-removed': '#d89fa4', // #bf616a, moved to 4.5:1
    },
  },
  // Solarized Dark, microsoft/vscode (MIT) extensions/theme-solarized-dark
  {
    id: 'solarized-dark',
    label: 'Solarized Dark',
    kind: 'dark',
    colors: {
      body: '#93a1a1',
      heading: '#48a0de', // #268bd2, moved to 4.5:1
      subheading: '#2ca9a0', // #2aa198, moved to 4.5:1
      strong: '#e175a9', // #d33682, moved to 4.5:1
      em: '#9094d3', // #6c71c4, moved to 4.5:1
      del: '#859ca3', // #586e75, moved to 4.5:1
      link: '#2ca9a0', // #2aa198, moved to 4.5:1
      code: '#eb794a', // #cb4b16, moved to 4.5:1
      'code-block': '#93a1a1',
      quote: '#8ea300', // #859900, moved to 4.5:1
      'quote-rule': '#657e86', // #586e75, moved to 3:1
      'list-marker': '#c29300', // #b58900, moved to 4.5:1
      'table-head': '#c29300', // #b58900, moved to 4.5:1
      user: '#eee8d5',
      'tool-name': '#e87775', // #dc322f, moved to 4.5:1
      'tool-target': '#859ca3', // #586e75, moved to 4.5:1
      'syn-keyword': '#8ea300', // #859900, moved to 4.5:1
      'syn-string': '#2ca9a0', // #2aa198, moved to 4.5:1
      'syn-number': '#e175a9', // #d33682, moved to 4.5:1
      'syn-comment': '#859ca3', // #586e75, moved to 4.5:1
      'syn-function': '#48a0de', // #268bd2, moved to 4.5:1
      'syn-type': '#eb794a', // #cb4b16, moved to 4.5:1
      'syn-property': '#48a0de', // #268bd2, moved to 4.5:1
      'syn-variable': '#48a0de', // #268bd2, moved to 4.5:1
      'syn-tag': '#48a0de', // #268bd2, moved to 4.5:1
      'syn-attr': '#93a1a1',
      'syn-meta': '#9094d3', // #6c71c4, moved to 4.5:1
      'syn-added': '#8ea300', // #859900, moved to 4.5:1
      'syn-removed': '#e87775', // #dc322f, moved to 4.5:1
    },
  },
  // Cursor Light, Cursor 3.32.24 bundled extensions/theme-cursor/themes/cursor-light-color-theme.json (no published license)
  {
    id: 'cursor-light',
    label: 'Cursor Light',
    kind: 'light',
    colors: {
      body: '#1c1c1c',
      heading: '#054991',
      subheading: '#085ab2',
      strong: '#c14c00',
      em: '#7547d0',
      del: '#747474', // #777777, moved to 4.5:1
      link: '#085ab2',
      code: '#00723e',
      'code-block': '#1c1c1c',
      quote: '#575757',
      'quote-rule': '#929292', // #adadad, moved to 3:1
      'list-marker': '#8e1921',
      'table-head': '#aa6300',
      user: '#008273',
      'tool-name': '#c62378',
      'tool-target': '#747474', // #777777, moved to 4.5:1
      'syn-keyword': '#8e1921',
      'syn-string': '#7547d0',
      'syn-number': '#881551',
      'syn-comment': '#747474', // #777777, moved to 4.5:1
      'syn-function': '#c14c00',
      'syn-type': '#054991',
      'syn-property': '#054991',
      'syn-variable': '#054991',
      'syn-tag': '#00723e',
      'syn-attr': '#3d2270',
      'syn-meta': '#008273',
      'syn-added': '#00723e',
      'syn-removed': '#8e1921',
    },
  },
  // GitHub Light Default, primer/github-vscode-theme (MIT), published as github-light-default.json (shikijs tm-themes)
  {
    id: 'github-light',
    label: 'GitHub Light',
    kind: 'light',
    colors: {
      body: '#1f2328',
      heading: '#0550ae',
      subheading: '#8250df',
      strong: '#953800',
      em: '#8250df',
      del: '#6a737d', // #6e7781, moved to 4.5:1
      link: '#0969da',
      code: '#0a3069',
      'code-block': '#1f2328',
      quote: '#116329',
      'quote-rule': '#1a7f37',
      'list-marker': '#0550ae',
      'table-head': '#cf222e',
      user: '#1b7c83',
      'tool-name': '#9a6700',
      'tool-target': '#6a737d', // #6e7781, moved to 4.5:1
      'syn-keyword': '#cf222e',
      'syn-string': '#0a3069',
      'syn-number': '#0550ae',
      'syn-comment': '#6a737d', // #6e7781, moved to 4.5:1
      'syn-function': '#8250df',
      'syn-type': '#953800',
      'syn-property': '#0550ae',
      'syn-variable': '#953800',
      'syn-tag': '#116329',
      'syn-attr': '#0550ae',
      'syn-meta': '#8250df',
      'syn-added': '#116329',
      'syn-removed': '#82071e',
    },
  },
  // Ayu Light, ayu-theme/vscode-ayu (MIT) ayu-light.json
  {
    id: 'ayu-light',
    label: 'Ayu Light',
    kind: 'light',
    colors: {
      body: '#5c6166',
      heading: '#5e7d00', // #86b300, moved to 4.5:1
      subheading: '#1479ad', // #22a4e6, moved to 4.5:1
      strong: '#e31818', // #f07171, moved to 4.5:1
      em: '#8d5bc0', // #a37acc, moved to 4.5:1
      del: '#717377', // #adaeb1, moved to 4.5:1
      link: '#267b98', // #55b4d4, moved to 4.5:1
      code: '#2d7f64', // #4cbf99, moved to 4.5:1
      'code-block': '#5c6166',
      quote: '#717377', // #adaeb1, moved to 4.5:1
      'quote-rule': '#8f9094', // #adaeb1, moved to 3:1
      'list-marker': '#a56409', // #f29718, moved to 4.5:1
      'table-head': '#bf5205', // #fa8532, moved to 4.5:1
      user: '#1479ad', // #22a4e6, moved to 4.5:1
      'tool-name': '#976900', // #eba400, moved to 4.5:1
      'tool-target': '#717377', // #adaeb1, moved to 4.5:1
      'syn-keyword': '#bf5205', // #fa8532, moved to 4.5:1
      'syn-string': '#5e7d00', // #86b300, moved to 4.5:1
      'syn-number': '#8d5bc0', // #a37acc, moved to 4.5:1
      'syn-comment': '#717377', // #adaeb1, moved to 4.5:1
      'syn-function': '#976900', // #eba400, moved to 4.5:1
      'syn-type': '#1479ad', // #22a4e6, moved to 4.5:1
      'syn-property': '#267b98', // #55b4d4, moved to 4.5:1
      'syn-variable': '#e31818', // #f07171, moved to 4.5:1
      'syn-tag': '#267b98', // #55b4d4, moved to 4.5:1
      'syn-attr': '#976900', // #eba400, moved to 4.5:1
      'syn-meta': '#8d5bc0', // #a37acc, moved to 4.5:1
      'syn-added': '#47802c', // #6cbf43, moved to 4.5:1
      'syn-removed': '#e6001a', // #ff7383, moved to 4.5:1
    },
  },
  // Catppuccin Latte, catppuccin/palette (MIT) palette.json, mapped as catppuccin/vscode does
  {
    id: 'catppuccin-latte',
    label: 'Catppuccin Latte',
    kind: 'light',
    colors: {
      body: '#4c4f69',
      heading: '#d00f38', // #d20f39, moved to 4.5:1
      subheading: '#b74301', // #fe640b, moved to 4.5:1
      strong: '#cd1c2b', // #e64553, moved to 4.5:1
      em: '#8737ef', // #8839ef, moved to 4.5:1
      del: '#65677a', // #7c7f93, moved to 4.5:1
      link: '#0d5af4', // #1e66f5, moved to 4.5:1
      code: '#307820', // #40a02b, moved to 4.5:1
      'code-block': '#4c4f69',
      quote: '#be1d93', // #ea76cb, moved to 4.5:1
      'quote-rule': '#e243b8', // #ea76cb, moved to 3:1
      'list-marker': '#12747a', // #179299, moved to 4.5:1
      'table-head': '#925d13', // #df8e1d, moved to 4.5:1
      user: '#177383', // #209fb5, moved to 4.5:1
      'tool-name': '#3654fc', // #7287fd, moved to 4.5:1
      'tool-target': '#65677a', // #7c7f93, moved to 4.5:1
      'syn-keyword': '#8737ef', // #8839ef, moved to 4.5:1
      'syn-string': '#307820', // #40a02b, moved to 4.5:1
      'syn-number': '#b74301', // #fe640b, moved to 4.5:1
      'syn-comment': '#65677a', // #7c7f93, moved to 4.5:1
      'syn-function': '#0d5af4', // #1e66f5, moved to 4.5:1
      'syn-type': '#925d13', // #df8e1d, moved to 4.5:1
      'syn-property': '#3654fc', // #7287fd, moved to 4.5:1
      'syn-variable': '#cd1c2b', // #e64553, moved to 4.5:1
      'syn-tag': '#0d5af4', // #1e66f5, moved to 4.5:1
      'syn-attr': '#925d13', // #df8e1d, moved to 4.5:1
      'syn-meta': '#b74301', // #fe640b, moved to 4.5:1
      'syn-added': '#307820', // #40a02b, moved to 4.5:1
      'syn-removed': '#d00f38', // #d20f39, moved to 4.5:1
    },
  },
  // Atom One Light, akamud/vscode-theme-onelight (MIT) themes/OneLight.json
  {
    id: 'atom-one-light',
    label: 'Atom One Light',
    kind: 'light',
    colors: {
      body: '#383a42',
      heading: '#c82c1e', // #e45649, moved to 4.5:1
      subheading: '#1a5def', // #4078f2, moved to 4.5:1
      strong: '#8e6101', // #986801, moved to 4.5:1
      em: '#a626a4',
      del: '#676870', // #a0a1a7, moved to 4.5:1
      link: '#1a5def', // #4078f2, moved to 4.5:1
      code: '#3b763a', // #50a14f, moved to 4.5:1
      'code-block': '#383a42',
      quote: '#676870', // #a0a1a7, moved to 4.5:1
      'quote-rule': '#84858d', // #a0a1a7, moved to 3:1
      'list-marker': '#a626a4',
      'table-head': '#ca1243',
      user: '#0170a0', // #0184bc, moved to 4.5:1
      'tool-name': '#3153ff', // #526fff, moved to 4.5:1
      'tool-target': '#676870', // #a0a1a7, moved to 4.5:1
      'syn-keyword': '#a626a4',
      'syn-string': '#3b763a', // #50a14f, moved to 4.5:1
      'syn-number': '#8e6101', // #986801, moved to 4.5:1
      'syn-comment': '#676870', // #a0a1a7, moved to 4.5:1
      'syn-function': '#1a5def', // #4078f2, moved to 4.5:1
      'syn-type': '#8e6101', // #c18401, moved to 4.5:1
      'syn-property': '#c82c1e', // #e45649, moved to 4.5:1
      'syn-variable': '#c82c1e', // #e45649, moved to 4.5:1
      'syn-tag': '#c82c1e', // #e45649, moved to 4.5:1
      'syn-attr': '#8e6101', // #986801, moved to 4.5:1
      'syn-meta': '#0170a0', // #0184bc, moved to 4.5:1
      'syn-added': '#3b763a', // #50a14f, moved to 4.5:1
      'syn-removed': '#c82c1e', // #e45649, moved to 4.5:1
    },
  },
  // Solarized Light, microsoft/vscode (MIT) extensions/theme-solarized-light
  {
    id: 'solarized-light',
    label: 'Solarized Light',
    kind: 'light',
    colors: {
      body: '#566b72', // #586e75, moved to 4.5:1
      heading: '#1e6da5', // #268bd2, moved to 4.5:1
      subheading: '#1e726c', // #2aa198, moved to 4.5:1
      strong: '#be2a72', // #d33682, moved to 4.5:1
      em: '#5a5fbd', // #6c71c4, moved to 4.5:1
      del: '#5d6b6b', // #93a1a1, moved to 4.5:1
      link: '#1e726c', // #2aa198, moved to 4.5:1
      code: '#b64314', // #cb4b16, moved to 4.5:1
      'code-block': '#566b72', // #586e75, moved to 4.5:1
      quote: '#5f6e00', // #859900, moved to 4.5:1
      'quote-rule': '#768888', // #93a1a1, moved to 3:1
      'list-marker': '#826200', // #b58900, moved to 4.5:1
      'table-head': '#826200', // #b58900, moved to 4.5:1
      user: '#073642',
      'tool-name': '#ca2522', // #dc322f, moved to 4.5:1
      'tool-target': '#5d6b6b', // #93a1a1, moved to 4.5:1
      'syn-keyword': '#5f6e00', // #859900, moved to 4.5:1
      'syn-string': '#1e726c', // #2aa198, moved to 4.5:1
      'syn-number': '#be2a72', // #d33682, moved to 4.5:1
      'syn-comment': '#5d6b6b', // #93a1a1, moved to 4.5:1
      'syn-function': '#1e6da5', // #268bd2, moved to 4.5:1
      'syn-type': '#b64314', // #cb4b16, moved to 4.5:1
      'syn-property': '#1e6da5', // #268bd2, moved to 4.5:1
      'syn-variable': '#1e6da5', // #268bd2, moved to 4.5:1
      'syn-tag': '#1e6da5', // #268bd2, moved to 4.5:1
      'syn-attr': '#5d6b6b', // #93a1a1, moved to 4.5:1
      'syn-meta': '#5a5fbd', // #6c71c4, moved to 4.5:1
      'syn-added': '#5f6e00', // #859900, moved to 4.5:1
      'syn-removed': '#ca2522', // #dc322f, moved to 4.5:1
    },
  },
]
