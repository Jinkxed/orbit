/** One icon: a glyph by id (see ICONS) and, optionally, a hue (see HUES). */
export interface IconRef {
  icon: string
  hue?: string
}

/**
 * An icon theme's data: a flat map from a pattern to an icon, so a theme file holds it as plain strings. Values are
 * an icon id, optionally followed by a hue: `"file-code"`, `"file-code blue"`. Keys, lowercase:
 *
 * - `package.json`: a whole file name.
 * - `tsconfig*`: a file name prefix.
 * - `*.ts`, `*.config.ts`: a file name suffix; the longest that matches wins.
 * - `*`: any other file.
 * - `src/`: a folder by name; `*` + `/` (as one key) any other folder.
 * - `tool:read` (and the other tool kinds): a tool call that does not act on one file.
 *
 * A file is matched by its whole name, then a prefix, then a suffix. An unknown icon id draws `file`; an unknown or
 * missing hue draws the quiet monochrome color.
 */
export type IconThemeData = Record<string, string>
