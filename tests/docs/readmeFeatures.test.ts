import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TEXT_VARS, TOKEN_KINDS } from '../../src/shared/textTheme'
import { PROVIDERS } from '../../src/shared/types'
import { PROVIDER_NAME } from '../../src/renderer/providerNames'
import { NOT_SUPPORTED, SUPPORTED } from '../../src/renderer/SupportedFeatures'
import { HUES, ICONS } from '../../src/renderer/theme/icons/glyphs'
import type { ToolKind } from '../../src/renderer/thread/toolViews'

/**
 * The README repeats lists the app owns: Settings > Supported features, and the names a theme file may use. These keep
 * them in step. When one fails, paste the expected text into README.md.
 */
const readme = readFileSync(join(__dirname, '../../README.md'), 'utf8')

const START = '<!-- supported:start -->'
const END = '<!-- supported:end -->'

const cell = (text: string) => text.replaceAll('|', '\\|')

function supportedBlock(): string {
  const head = `| Feature | ${PROVIDERS.map((p) => PROVIDER_NAME[p]).join(' | ')} |`
  const rule = `| --- | ${PROVIDERS.map(() => '---').join(' | ')} |`
  const rows = SUPPORTED.map((f) => `| ${cell(f.name)} | ${PROVIDERS.map((p) => cell(f.support[p])).join(' | ')} |`)
  const not = NOT_SUPPORTED.map((item) => `- ${item}`)
  return [head, rule, ...rows, '', '**Not supported**', '', ...not].join('\n')
}

/** Every tool kind an icon theme can name, in the README's order; the type check keeps it complete. */
const TOOL_KINDS = { read: 1, edit: 1, search: 1, list: 1, command: 1, web: 1, agent: 1, plan: 1, other: 1 } satisfies Record<ToolKind, 1>

/** A README line that ends naming a theme vocabulary: `prefix` then every name, in code, comma separated, and no more. */
const oneOf = (prefix: string, names: Iterable<string>) => {
  const line = `${prefix} ${[...names].map((n) => `\`${n}\``).join(', ')}`
  return new RegExp(`${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm')
}

describe('README', () => {
  it('feature tables match Settings > Supported features', () => {
    const start = readme.indexOf(START)
    const end = readme.indexOf(END)
    expect(start, `README.md needs the line ${START}`).toBeGreaterThan(-1)
    expect(end, `README.md needs the line ${END}`).toBeGreaterThan(start)
    expect(readme.slice(start + START.length, end).trim()).toBe(supportedBlock())
  })

  it('theme how-to names every text variable, tool kind, icon and hue, and nothing else', () => {
    const plain = TEXT_VARS.filter((v) => !v.startsWith('syn-'))
    expect(readme).toMatch(oneOf('`--text-` followed by one of:', plain))
    expect(readme).toMatch(oneOf('`--text-syn-` followed by one of:', TOKEN_KINDS))
    expect(readme).toMatch(oneOf('`tool:` followed by one of:', Object.keys(TOOL_KINDS)))
    expect(readme).toMatch(oneOf('Icons, one of:', Object.keys(ICONS)))
    expect(readme).toMatch(oneOf('Hues, one of:', HUES))
  })
})
