import { describe, expect, it } from 'vitest'
import { COLOR_THEMES } from '../../src/renderer/theme/color'
import { declaredVars } from '../../src/renderer/theme/color/light'
import { oklch, parse, relativeOklch, resolve, rootBlock, tokensOf } from './contrast'

const root = declaredVars(rootBlock)

/** The brand marks' colors, from the lobe-icons 1.102.0 color variants (claude-color.svg, gemini-color.svg), in OKLCH. */
const BRANDS = [
  ['--host-claude', oklch(parse('#D97757'))],
  ['--host-gemini', oklch(parse('#3186FF'))],
] as const

// Contrast for the marks is colorThemes.test.ts's, with the other 3:1 pairs.
describe('host mark colors', () => {
  it.each(BRANDS)("%s is the theme's accent turned to its brand's hue, no stronger than the brand", (token, [, c, h]) => {
    const declared = relativeOklch(root[token]!)
    const expected = `oklch(from var(--fg-accent-blue) l min(c, ${c.toFixed(3)}) ${h.toFixed(2)})`
    expect(declared?.from, `theme.css ${token}: ${expected}`).toBe('var(--fg-accent-blue)')
    expect(declared!.cap, `theme.css ${token}: ${expected}`).toBeCloseTo(c, 2)
    expect(declared!.hue, `theme.css ${token}: ${expected}`).toBeCloseTo(h, 1)
  })

  it.each(['--host-codex', '--host-dot', '--host-openrouter'])("%s, a monochrome mark (OpenAI's, OpenRouter's), is the theme's text", (token) => {
    expect(root[token]).toBe('var(--fg-primary)')
  })

  // The cap keeps a vivid accent from pushing a mark out of gamut, where clipping moves it off its color (light themes'
  // Claude went red without it). What is left is slight: Dracula's Gemini loses about 0.012 chroma and 2 degrees.
  it.each(COLOR_THEMES.map((t) => [t.id, t] as const))('%s draws the marks at the accent lightness, in their brand colors', (_id, theme) => {
    const tokens = tokensOf(theme)
    const [accentL, accentC] = oklch(parse(resolve(tokens, '--fg-accent-blue')))
    for (const [token, [, c, h]] of BRANDS) {
      const [l, chroma, hue] = oklch(parse(resolve(tokens, token)))
      const turn = Math.abs(hue - h) % 360
      expect(Math.abs(l - accentL), `${token} lightness`).toBeLessThan(0.03)
      expect(Math.abs(chroma - Math.min(accentC, c)), `${token} chroma`).toBeLessThan(0.02)
      expect(Math.min(turn, 360 - turn), `${token} hue`).toBeLessThan(3)
    }
  })
})
