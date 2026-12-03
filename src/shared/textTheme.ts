/**
 * The text level's variables, shared by the renderer (the thread viewer and its highlighter) and the theme-file
 * check in main: a text theme sets exactly these, so one from a file cannot reach a variable the rest of the app
 * reads (the design system's `--text-color`, say).
 */

/** The kinds a highlighted token can have; each is a `--text-syn-<kind>` color. */
export const TOKEN_KINDS = ['keyword', 'string', 'number', 'comment', 'function', 'type', 'property', 'variable', 'tag', 'attr', 'meta', 'added', 'removed'] as const
export type TokenKind = (typeof TOKEN_KINDS)[number]

/** Every text theme sets exactly these (as `--text-<name>`), and the thread viewer's CSS reads exactly these. */
export const TEXT_VARS = [
  'body',
  'heading',
  'subheading',
  'strong',
  'em',
  'del',
  'link',
  'code',
  'code-block',
  'quote',
  'quote-rule',
  'list-marker',
  'table-head',
  'user',
  'tool-name',
  'tool-target',
  ...TOKEN_KINDS.map((k) => `syn-${k}` as const),
] as const
export type TextVar = (typeof TEXT_VARS)[number]

/** The custom property a text variable is set as. */
export const textVar = (name: string): string => `--text-${name}`

export const TEXT_VAR_NAMES: ReadonlySet<string> = new Set(TEXT_VARS.map(textVar))
