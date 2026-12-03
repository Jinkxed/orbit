# Text themes: the thread viewer's Markdown and code coloring

Chad wants Orbit themeable at three levels, as VS Code and Cursor are: color (app and screens), icons, and text. This is the text level. A long agent reply used to read as one body color; each Markdown element now takes its own color, the way syntax highlighting separates a file, and fenced code is highlighted by language.

## What ships

- `src/renderer/theme/text/`: the text level of the theme core. `register()` (called from `theme/levels.ts`) registers `TEXT_THEMES` and the level spec (`label: 'Text'`, `defaultId: 'default'`, applied with core's `applyVars('text', ...)`). The saved choice, the Appearance row and theme files all come from the core.
- Each theme sets the same 29 `--text-*` custom properties. Values are references to design-system tokens (`--fg-data-*` scales, plus the color theme's `--fg-primary` and `--fg-tertiary` for body text and comments), never raw colors.
- Every text theme is a pair of palettes joined with CSS `light-dark()`: the dark ends of the data scales for a light ground, the light ends for a dark one. The color level sets `color-scheme` from its theme's kind, so any text theme reads on any color theme and none names a kind. (A light-only Paper was unreadable on the default dark ground; review round 1.)
  - `default` (Orbit): cool headings, warm bold, lilac italics, emerald table headers.
  - `paper` (Paper): warmer; lilac headings, pink bold, amber strings.
  - `dusk` (Dusk): more separation; pink headings and keywords, amber code.
- Theme files: a text theme file may set only `--text-*` keys (checkThemeDef rejects others, named by file), and any it leaves out keep Orbit's values.
- Elements themed: h2/h3 (heading), h4 to h6 (subheading), bold, italic, struck text, links, inline code, code block text, quote text and rule, list markers, table headers; in the thread, Chad's messages, tool names and tool targets.
- `src/renderer/thread/highlight.ts`: a dependency-free sticky-regex tokenizer for js/ts, json, bash, python, diff, css and html (with aliases). Tokens are keyword, string, number, comment, function, type, property, variable, tag, attr, meta, added, removed; unknown languages stay plain. No highlighter dependency was added.
- Only the thread viewer (`Markdown.module.css`, `ThreadView.module.css`) reads `--text-*`. A test keeps the CSS and the themes' variable set identical.

## Out of scope

Line numbers, copy buttons and per-language theme overrides.

Screenshots of the fixture thread, each text theme on the Default dark and Light color themes: `docs/superpowers/plans/acceptance-shots/text-theme-{orbit,paper,dusk}-{dark,light}.png`.
