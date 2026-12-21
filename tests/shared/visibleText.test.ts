import { describe, expect, it } from 'vitest'
import { hasHidden, visible } from '../../src/shared/visibleText'

describe('visible', () => {
  it('writes out every invisible character by category: astral tags, isolates, Hangul fillers, separators', () => {
    expect(visible('a\u{E0041}b')).toBe('a\\u{e0041}b')
    expect(visible('a\u2066b\u2069')).toBe('a\\u{2066}b\\u{2069}')
    expect(visible('a\u115Fb\u1160\u3164\uFFA0')).toBe('a\\u{115f}b\\u{1160}\\u{3164}\\u{ffa0}')
    expect(visible('a\u2028b\u2029\u00ad\ufeff')).toBe('a\\u{2028}b\\u{2029}\\u{ad}\\u{feff}')
    expect(visible('café 日本 ✓')).toBe('café 日本 ✓')
  })

  it('keeps newline and tab as they are', () => {
    expect(visible('tab\tand\nnewline stay')).toBe('tab\tand\nnewline stay')
  })
})

describe('hasHidden', () => {
  it('is true exactly when visible() would write a character out', () => {
    for (const text of ['rm -rf /tmp/a\u202e', 'ls\u{E0041}', 'echo \u200fhi', 'a\rb', 'x\u2028y', 'a\u3164b']) {
      expect(hasHidden(text)).toBe(true)
    }
    for (const text of ['ls -la', 'printf "a\\tb"\n', 'echo\tcafé 日本']) expect(hasHidden(text)).toBe(false)
  })
})
