/** Each balanced top-level {...} span in the text, in order; braces inside JSON strings are skipped. */
export function* objectSpans(text: string): Generator<string> {
  let depth = 0
  let start = -1
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"' && depth > 0) inString = true
    else if (c === '{') {
      if (depth++ === 0) start = i
    } else if (c === '}' && depth > 0 && --depth === 0) yield text.slice(start, i + 1)
  }
}
