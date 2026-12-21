import dsTokens from '@orbit/design-system/tokens.css?raw'
import orbitTheme from '../../src/renderer/theme.css?raw'
import type { ColorTheme } from '../../src/renderer/theme/color'
import { declaredVars } from '../../src/renderer/theme/color/light'

/** theme.css's :root block: the tokens every color theme overrides. */
export const rootBlock = orbitTheme.slice(orbitTheme.indexOf(':root {'), orbitTheme.indexOf('\n}\n'))

/** Custom properties as the cascade leaves them on :root: the design system, then theme.css, then the theme's own. */
export const tokensOf = (theme: ColorTheme) => ({ ...declaredVars(dsTokens), ...declaredVars(rootBlock), ...theme.data })

export function resolve(tokens: Record<string, string>, name: string, depth = 0): string {
  const value = tokens[name]
  if (value === undefined) throw new Error(`${name} is not defined`)
  if (depth > 20) throw new Error(`${name} does not resolve`)
  return value.replace(/var\((--[\w-]+)\)/g, (_m, ref: string) => resolve(tokens, ref, depth + 1))
}

export type Rgba = [number, number, number, number]

// sRGB and OKLCH (Björn Ottosson's OKLab, as CSS defines it), for the relative oklch() colors theme.css uses.
const toLinear = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const fromLinear = (c: number) => 255 * Math.min(1, Math.max(0, c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))

/** A color's OKLCH lightness, chroma and hue (degrees). */
export function oklch([r, g, b]: Rgba): [number, number, number] {
  const [lr, lg, lb] = [r, g, b].map(toLinear) as [number, number, number]
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return [L, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360]
}

/** An OKLCH color back in sRGB, clipped to its gamut. */
function fromOklch(L: number, C: number, H: number, alpha: number): Rgba {
  const h = (H * Math.PI) / 180
  const [A, B] = [C * Math.cos(h), C * Math.sin(h)]
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3
  return [
    fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    alpha,
  ]
}

/** `oklch(from X l min(c, M) H)`, the form theme.css turns the accent to a brand's hue with: X, the chroma cap M, hue H. */
export function relativeOklch(color: string): { from: string; cap: number; hue: number } | null {
  const m = /^oklch\(from\s+(.+?)\s+l\s+min\(c,\s*([\d.]+)\)\s+([\d.]+)\)$/.exec(color)
  return m ? { from: m[1]!, cap: Number(m[2]), hue: Number(m[3]) } : null
}

export function parse(color: string): Rgba {
  // The footer changes only OKLab lightness. The equivalent OKLCH adjustment preserves chroma and hue.
  const shade = /^oklab\(from (.+?) max\(([\d.]+), l - ([\d.]+)\) a b \/ 1\)$/.exec(color)
  if (shade) {
    const [L, C, H] = oklch(parse(shade[1]!))
    return fromOklch(Math.max(Number(shade[2]), L - Number(shade[3])), C, H, 1)
  }
  // A relative oklch(): its source with the chroma capped and the hue set.
  const relative = relativeOklch(color)
  if (relative) {
    const from = parse(relative.from)
    const [L, C] = oklch(from)
    return fromOklch(L, Math.min(C, relative.cap), relative.hue, from[3])
  }
  // color-mix(in srgb, A p%, B): A and B mixed in premultiplied alpha, p of A, as browsers mix them.
  const mix = /^color-mix\(in srgb,\s*(.+?)\s+(\d+(?:\.\d+)?)%\s*,\s*(.+)\)$/.exec(color)
  if (mix) {
    const [a, b, p] = [parse(mix[1]!), parse(mix[3]!), Number(mix[2]) / 100]
    const alpha = a[3] * p + b[3] * (1 - p)
    const channel = (i: number) => (a[i]! * a[3] * p + b[i]! * b[3] * (1 - p)) / alpha
    return [channel(0), channel(1), channel(2), alpha]
  }
  const hex = /^#([0-9a-f]{6})$/i.exec(color)
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)).concat(1) as Rgba
  const fn = /^rgba?\(([^)]+)\)$/.exec(color)
  if (fn) {
    const [r, g, b, a = '1'] = fn[1].split(',').map((p) => p.trim())
    return [Number(r), Number(g), Number(b), Number(a)]
  }
  throw new Error(`Not a color: ${color}`)
}
export const over = ([r, g, b, a]: Rgba, [br, bg, bb]: Rgba): Rgba => [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a), 1]
const luminance = ([r, g, b]: Rgba) => {
  const lin = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/** A token's color as painted: laid over the page base when translucent. */
export function painted(tokens: Record<string, string>, color: string): Rgba {
  const base = parse(resolve(tokens, '--bg-base'))
  return over(parse(color.startsWith('--') ? resolve(tokens, color) : color), base)
}

/** WCAG contrast of a (possibly translucent) color over an opaque painted ground. */
export function ratio(fg: Rgba, ground: Rgba): number {
  const [l1, l2] = [luminance(over(fg, ground)), luminance(ground)].sort((a, b) => b - a)
  return (l1 + 0.05) / (l2 + 0.05)
}

/** WCAG contrast of a (possibly translucent) foreground, token or literal color, over a background token laid on the page base. */
export function contrast(tokens: Record<string, string>, fg: string, bg: string): number {
  return ratio(parse(fg.startsWith('--') ? resolve(tokens, fg) : fg), painted(tokens, bg))
}

/** One side of a text theme value: a token, `var(--a)`, or an editor theme's own color, `#rrggbb`. */
const SIDE = String.raw`var\(--[\w-]+\)|#[0-9a-f]{6}`

/** A text theme value's light and dark sides: `light-dark(<light>, <dark>)`, or one side for both; undefined when it is neither. */
export function sides(value: string): [light: string, dark: string] | undefined {
  if (new RegExp(`^(?:${SIDE})$`).test(value)) return [value, value]
  const pair = new RegExp(`^light-dark\\((${SIDE}), (${SIDE})\\)$`).exec(value)
  return pair ? [pair[1]!, pair[2]!] : undefined
}

/** A text theme's values as drawn on a light or dark ground, the side the page's color-scheme picks. */
export const onGround = (data: Record<string, string>, kind: 'light' | 'dark'): Record<string, string> =>
  Object.fromEntries(
    Object.entries(data).map(([name, value]) => {
      const both = sides(value)
      if (!both) throw new Error(`${name}: ${value} is not a token, a lowercase #rrggbb or a light-dark() of them`)
      return [name, both[kind === 'light' ? 0 : 1]]
    }),
  )

/** CIE76 color difference between two painted colors: about 2 is barely seen, 15 and up reads as a different color. */
export function deltaE(a: Rgba, b: Rgba): number {
  const lab = ([r, g, bl]: Rgba) => {
    const [R, G, B] = [toLinear(r), toLinear(g), toLinear(bl)]
    const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
    const x = f((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047)
    const y = f(R * 0.2126 + G * 0.7152 + B * 0.0722)
    const z = f((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883)
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
  }
  const [p, q] = [lab(a), lab(b)]
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
}
