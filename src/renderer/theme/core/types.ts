export type { Appearance, ThemeDef, ThemeFileError, ThemeFiles, ThemeKind, ThemeLevel } from '../../../shared/themes'
import type { ThemeDef, ThemeLevel } from '../../../shared/themes'

/** How a level takes effect. Registered once per level by the session that owns that level. */
export interface ThemeLevelSpec<D = unknown> {
  level: ThemeLevel
  /** The settings row's label: "Color", "Text", "Icons". */
  label: string
  defaultId: string
  /** color/text: applyVars; icon: updates what its hook reads. */
  apply(def: ThemeDef<D>): void
  /**
   * Throws, with why, when a theme file's theme of this level breaks the level's own rule, past the shape main checks
   * (checkThemeDef): the color level's names come from the app's stylesheets, which only the renderer reads.
   */
  check?(def: ThemeDef<D>): void
}
