/**
 * What a color theme may set a token to: a color, and nothing that can load a resource. A color theme's tokens go on
 * :root, where a value in a property that takes images (a background) could fetch one.
 */

/** CSS's named colors (CSS Color 4), with transparent and currentcolor. */
const NAMED = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue
  chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey
  darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray
  darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
  fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki
  lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen
  lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
  limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive
  olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum
  powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver
  skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
  whitesmoke yellow yellowgreen transparent currentcolor`.split(/\s+/),
)

/** The functions a color value may be, and the ones it may call inside (math too): none of them loads anything. */
const COLOR_FUNCTIONS = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix', 'light-dark', 'var'])
const INNER_FUNCTIONS = new Set([...COLOR_FUNCTIONS, 'calc', 'min', 'max', 'clamp'])

/** A value that could fetch something: url() and the other image and source functions, or a CSS escape that spells one. */
export const LOADS = /url\(|image(?:-set)?\(|src\(|cross-fade\(|element\(|\\/i

/**
 * Whether a value is a color: a hex color, a named one, or one call of a color function (or var()) spanning the whole
 * value, built only of words, numbers, units and the color functions (calc(), min(), max() and clamp() inside). No
 * quotes or escapes.
 */
export function isColorValue(value: string): boolean {
  const v = value.trim().toLowerCase()
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(v) || NAMED.has(v)) return true
  if (!/^[a-z0-9#.,%\s()/+*-]+$/.test(v)) return false
  const outer = /^([a-z-]+)\(/.exec(v)
  if (!outer || !COLOR_FUNCTIONS.has(outer[1]!)) return false
  if (![...v.matchAll(/([a-z-]*)\(/g)].every((m) => INNER_FUNCTIONS.has(m[1]!))) return false
  // Balanced, and the outer call closes at the value's end.
  let depth = 0
  for (let i = 0; i < v.length; i++) {
    if (v[i] === '(') depth++
    else if (v[i] === ')' && (--depth < 0 || (depth === 0 && i !== v.length - 1))) return false
  }
  return depth === 0
}
