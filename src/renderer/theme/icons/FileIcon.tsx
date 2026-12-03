import { Icon } from '@orbit/design-system'
import type { ToolKind } from '../../thread/toolViews'
import { findTheme, useTheme } from '../core'
import { iconFor, toolIconFor } from './fileKind'
import { ICONS } from './glyphs'
import './hues.css'
import type { IconRef, IconThemeData } from './types'

/** `sm` beside body text, `xs` beside small text (the design system's icon sizes). */
type IconSize = 'xs' | 'sm'

/**
 * The active icon theme's data; before the first applyAppearance (isolated renders), the built-in default's, and
 * with no icon level at all, none (every icon the generic one). Drawing an icon never throws.
 */
const useIconData = (): IconThemeData =>
  (useTheme<IconThemeData>('icon') ?? findTheme('icon', 'default'))?.data as IconThemeData | undefined ?? {}

/**
 * One themed icon, already checked against the glyphs and hues Orbit has: its glyph in its hue (the deeper step on a
 * light color theme), or the quiet monochrome color without one. Decorative: the text beside it says what it is.
 */
function ThemedIcon({ iconRef, size = 'sm' }: { iconRef: IconRef; size?: IconSize }) {
  const light = useTheme('color')?.kind === 'light'
  const Glyph = ICONS[iconRef.icon]!
  const color = iconRef.hue ? `var(--icon-hue-${iconRef.hue}${light ? '-on-light' : ''})` : 'var(--fg-tertiary)'
  return <Icon icon={<Glyph focusable={false} />} size={size} style={{ color, alignSelf: 'center' }} data-icon={iconRef.icon} />
}

/** The icon for the file at `path` (a trailing slash marks a folder) under the active icon theme. */
export function FileIcon({ path, size }: { path: string; size?: IconSize }) {
  return <ThemedIcon iconRef={iconFor(path, useIconData())} size={size} />
}

/** The icon for what a tool call did (ran, searched, fetched) under the active icon theme. */
export function ToolKindIcon({ kind, size }: { kind: ToolKind; size?: IconSize }) {
  return <ThemedIcon iconRef={toolIconFor(kind, useIconData())} size={size} />
}
