// @vitest-environment node
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeVersionReader, parseClaudeVersion, VERSION_STALE_MS } from '../../../src/main/providers/claude/version'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-claude-version-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** A versioned install like Claude Code's: versions/<v> files, and a `claude` link pointing at one. */
function install(version: string): string {
  const file = join(dir, version)
  writeFileSync(file, '')
  const link = join(dir, 'claude')
  try {
    unlinkSync(link)
  } catch {
    // first install
  }
  symlinkSync(file, link)
  return link
}

describe('claude --version', () => {
  it('reads the leading version', () => {
    expect(parseClaudeVersion('2.1.319 (Claude Code)\n')).toBe('2.1.319')
    expect(parseClaudeVersion('Claude Code')).toBeNull()
  })

  it('runs --version once per install, and again when the link moves to a new version', async () => {
    const link = install('2.1.319')
    let runs = 0
    const read = claudeVersionReader({
      bin: async () => link,
      run: async () => {
        runs++
        return `${runs === 1 ? '2.1.319' : '2.1.321'} (Claude Code)`
      },
    })
    expect(await read()).toBe('2.1.319')
    expect(await read()).toBe('2.1.319')
    expect(runs).toBe(1)
    install('2.1.321')
    expect(await read()).toBe('2.1.321')
    expect(runs).toBe(2)
  })

  it('reads again when the binary itself is replaced in place', async () => {
    const link = install('2.1.319')
    let runs = 0
    const read = claudeVersionReader({ bin: async () => link, run: async () => `2.1.3${19 + runs++} (Claude Code)` })
    expect(await read()).toBe('2.1.319')
    utimesSync(join(dir, '2.1.319'), new Date(), new Date(Date.now() + 60_000))
    expect(await read()).toBe('2.1.320')
  })

  it('is null when claude is not found, and looks for it again next time', async () => {
    const link = install('2.1.321')
    let lookups = 0
    const read = claudeVersionReader({
      bin: async () => {
        if (lookups++ === 0) throw new Error('claude not found on PATH')
        return link
      },
      run: async () => '2.1.321 (Claude Code)',
    })
    expect(await read()).toBeNull()
    expect(await read()).toBe('2.1.321')
  })

  it('callers that ask at once share one --version', async () => {
    const link = install('2.1.321')
    let runs = 0
    const read = claudeVersionReader({ bin: async () => link, run: async () => (runs++, '2.1.321 (Claude Code)') })
    expect(await Promise.all([read(), read(), read()])).toEqual(['2.1.321', '2.1.321', '2.1.321'])
    expect(runs).toBe(1)
  })

  it('a failed --version reads as null and is tried again next time', async () => {
    const link = install('2.1.321')
    let runs = 0
    const read = claudeVersionReader({
      bin: async () => link,
      run: async () => (runs++ === 0 ? Promise.reject(new Error('timed out')) : '2.1.321 (Claude Code)'),
    })
    expect(await read()).toBeNull()
    expect(await read()).toBe('2.1.321')
  })

  it('reads again after VERSION_STALE_MS even when the binary is unchanged (a wrapper install updates under it)', async () => {
    const link = install('2.1.319')
    let t = 0
    let runs = 0
    const read = claudeVersionReader({ bin: async () => link, now: () => t, run: async () => `2.1.3${19 + 2 * runs++} (Claude Code)` })
    expect(await read()).toBe('2.1.319')
    t = VERSION_STALE_MS
    expect(await read()).toBe('2.1.319')
    t = VERSION_STALE_MS + 1
    expect(await read()).toBe('2.1.321')
  })
})
