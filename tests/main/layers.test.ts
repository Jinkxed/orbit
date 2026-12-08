// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PROVIDER_NAME } from '../../src/shared/providerNames'
import { PROVIDERS } from '../../src/shared/types'

const ROOT = join(__dirname, '..', '..')
const MAIN = join(ROOT, 'src', 'main')

/** Every TypeScript file under `dir`. */
const sources = (dir: string): string[] =>
  (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).map((f) => join(dir, f))

describe('layers', () => {
  it('main never imports from the renderer: what both need lives in src/shared', () => {
    const offenders = sources(MAIN).filter((file) => /from ['"][^'"]*\/renderer\//.test(readFileSync(file, 'utf8')))
    expect(offenders.map((f) => relative(ROOT, f))).toEqual([])
  })

  it('PROVIDER_NAME, shared by Settings and the dot updates, names every provider', () => {
    expect(Object.keys(PROVIDER_NAME).sort()).toEqual([...PROVIDERS].sort())
    expect(PROVIDER_NAME.codex).toBe('ChatGPT')
  })
})
