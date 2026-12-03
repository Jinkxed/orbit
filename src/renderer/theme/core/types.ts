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
}
