import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { expect, it } from 'vitest'
import { COLOR_THEMES } from '../../src/renderer/theme/color'
import { declaredVars } from '../../src/renderer/theme/color/light'
import { TEXT_THEMES } from '../../src/renderer/theme/text'
import { onGround, over, painted, parse, ratio, resolve, tokensOf } from './contrast'

// Read from disk: Vitest blanks CSS imports, raw ones included, outside the config's css.include.
const composerCss = readFileSync(resolvePath(__dirname, '../../src/renderer/composer/SessionComposer.module.css'), 'utf8')

/** The custom properties a rule of the composer's stylesheet sets, read from the file as it ships. The selector must
 match the file's exactly, so a change to when a rule applies fails here too. */
function ruleVars(selector: string): Record<string, string> {
  const start = composerCss.indexOf(`\n${selector} {`)
  if (start < 0) throw new Error(`no rule ${selector}`)
  return declaredVars(composerCss.slice(start, composerCss.indexOf('}', start)))
}

// The rest state only; SessionComposer.module.css says why hovered and open controls keep the theme's text.
const atRest = ruleVars(".row :is([data-hierarchy='ghost'], [data-hierarchy='secondary']):not(:hover, [aria-expanded='true'], :disabled)")
const primary = ruleVars(".actions [data-hierarchy='primary']")

it("types in the text theme's user color, draws the attach, model, folder, permissions and mic controls in its link color, and fills Send and Stop with it", () => {
  expect(composerCss).toMatch(/\n\.input \{[^}]*\n {2}color: var\(--text-user\);/)
  expect(atRest).toEqual({ '--fg-primary': 'var(--text-link)', '--border-interactive-secondary-enabled': 'var(--text-link)' })
  expect(primary).toMatchObject({ '--bg-interactive-primary-enabled': 'var(--text-link)', '--fg-inverse-primary': 'var(--bg-elevation-1)' })
})

const PAIRINGS = COLOR_THEMES.flatMap((color) => TEXT_THEMES.map((text) => [`${color.id} + ${text.id}`, color, text] as const))

// The Send and Stop glyph is a mark on its fill, on the prompt box's raised surface: 3:1, at rest and hovered. The user
// and link colors themselves are colorThemes.test.ts's, as the thread draws them too.
it.each(PAIRINGS)('%s keeps the Send and Stop glyph readable', (_pair, color, text) => {
  const tokens = { ...tokensOf(color), ...onGround(text.data, color.kind ?? 'dark'), ...primary }
  const paint = (name: string) => parse(resolve(tokens, name))
  const surface = painted(tokens, '--bg-elevation-1')
  const low = ['--bg-interactive-primary-enabled', '--bg-interactive-primary-hover']
    .map((fill) => ({ fill, ratio: ratio(paint('--fg-inverse-primary'), over(paint(fill), surface)) }))
    .filter((p) => p.ratio < 3)
  expect(low).toEqual([])
})
