import { registerLevel, registerThemes } from '../core'
import { ICON_THEMES } from './themes'
import type { IconThemeData } from './types'

export { FileIcon, ToolKindIcon } from './FileIcon'
export { ICON_THEMES } from './themes'
export type { IconThemeData } from './types'

/**
 * The icon level: its built-in themes, and how it applies. Icons read the active theme through useTheme('icon'), so
 * applying needs nothing more than the core recording it.
 */
export function register(): void {
  registerThemes(ICON_THEMES)
  registerLevel<IconThemeData>({ level: 'icon', label: 'Icons', defaultId: 'default', apply: () => {} })
}
