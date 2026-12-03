import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { expect, it } from 'vitest'
import { COLOR_THEMES } from '../../src/renderer/theme/color'
import { declaredVars } from '../../src/renderer/theme/color/light'
import { over, painted, parse, ratio, resolve, tokensOf } from './contrast'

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

it('draws the attach, model, folder, permissions and mic labels and the mic ring in the accent, and fills Send and Stop with it', () => {
  expect(atRest).toEqual({ '--fg-primary': 'var(--fg-accent-blue)', '--border-interactive-secondary-enabled': 'var(--fg-accent-blue)' })
  expect(primary).toMatchObject({ '--bg-interactive-primary-enabled': 'var(--fg-accent-blue)', '--fg-inverse-primary': 'var(--bg-elevation-1)' })
})

// The accent on the bare surface is one of colorThemes.test.ts's PAIRS; the glyph on the fill is the composer's own.
it.each(COLOR_THEMES.map((t) => [t.id, t] as const))('%s keeps the Send and Stop glyph at 3:1 on its fill, at rest and hovered', (_id, theme) => {
  const tokens = { ...tokensOf(theme), ...primary }
  const color = (name: string) => parse(resolve(tokens, name))
  const surface = painted(tokens, '--bg-elevation-1')
  const low = ['--bg-interactive-primary-enabled', '--bg-interactive-primary-hover']
    .map((fill) => ({ fill, ratio: Number(ratio(color('--fg-inverse-primary'), over(color(fill), surface)).toFixed(2)) }))
    .filter((p) => p.ratio < 3)
  expect(low).toEqual([])
})
