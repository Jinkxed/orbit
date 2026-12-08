/**
 * The left rail's width with its names showing, in px: dragged between RAIL_MIN and RAIL_MAX, RAIL_DEFAULT until Chad
 * drags it. Folded to its icons it is a fixed narrow column (GoalTabs.module.css), whatever width it keeps for later.
 */
export const RAIL_MIN = 180
export const RAIL_MAX = 400
export const RAIL_DEFAULT = 248
/** The icon rail's width (the window's traffic lights take the first 80px), and the step of a resize by keyboard. */
export const RAIL_ICONS = 80
export const RAIL_STEP = 16

/** A width kept within the rail's range; anything unreadable is the default. */
export function clampRailWidth(width: number): number {
  if (!Number.isFinite(width)) return RAIL_DEFAULT
  return Math.round(Math.min(RAIL_MAX, Math.max(RAIL_MIN, width)))
}

/**
 * Where a drag of the rail's edge to `width` leaves it: folded to its icons (null) once the edge is pulled past halfway
 * from the narrowest named rail to the icon rail, otherwise named at that width within its range.
 */
export function railAt(width: number): number | null {
  return width < (RAIL_ICONS + RAIL_MIN) / 2 ? null : clampRailWidth(width)
}
