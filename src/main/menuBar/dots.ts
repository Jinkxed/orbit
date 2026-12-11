import type { NoticeTone } from '../../shared/notifications'

/**
 * The colored dots the menu bar's menu marks its items with, so what waits on Chad stands apart from news, in the hues
 * the bell tints them: Needs you amber, a session's message blue and a downloaded update green. A release is unmarked:
 * it is news, never waiting on him; its dot is clear (null), the spacer unmarked rows take (menuBarTemplate's aligned).
 * A native menu has no theme, so these are fixed: the default theme's Working blue and Ready green, and the design
 * system's data amber (the theme's Needs you yellow fades on a light menu).
 */
export const DOT_COLORS: Record<NoticeTone, string | null> = {
  'needs-you': '#f59e0b',
  session: '#339cff',
  update: '#40c977',
  release: null,
}

/** A dot's size in points: a menu item's icon column is 16, and a smaller dot reads as a mark, not an icon. */
export const DOT_POINTS = 10

/**
 * A dot of `color` (#rrggbb) centered in a square `size` pixels across, as raw BGRA pixels (premultiplied, as
 * Electron's nativeImage.createFromBitmap takes them), its edge antialiased by each pixel's coverage; null, all clear.
 */
export function dotBitmap(size: number, color: string | null): Buffer {
  const out = Buffer.alloc(size * size * 4)
  if (color === null) return out
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)) as [number, number, number]
  const center = size / 2
  const radius = size * 0.4
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Coverage from the pixel center's distance to the edge, a pixel's width of ramp.
      const alpha = Math.min(1, Math.max(0, radius - Math.hypot(x + 0.5 - center, y + 0.5 - center) + 0.5))
      const i = (y * size + x) * 4
      out[i] = Math.round(b * alpha)
      out[i + 1] = Math.round(g * alpha)
      out[i + 2] = Math.round(r * alpha)
      out[i + 3] = Math.round(255 * alpha)
    }
  }
  return out
}
