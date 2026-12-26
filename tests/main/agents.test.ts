// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { everyAgent } from '../../src/shared/agents'

import { createAgentDetector } from '../../src/main/agents'
import { codexBinPath } from '../../src/main/providers/codex/binary'
import { isExecutable } from '../../src/main/providers/common'
import { installedClaudeBin, resolveClaudeBin } from '../../src/main/providers/claude/binary'
import { resolveGeminiBin } from '../../src/main/providers/gemini/binary'

type Lookup = (command: string) => Promise<string | null>

describe('createAgentDetector', () => {
  const codexPath = codexBinPath({})

  it('uses ORBIT_CLAUDE_BIN and ORBIT_GEMINI_BIN without a lookup: executable is installed, else missing', async () => {
    const lookup = vi.fn<Lookup>(async () => null)
    const detector = createAgentDetector({
      env: { ORBIT_CLAUDE_BIN: '/x/claude', ORBIT_GEMINI_BIN: '/x/agy', ORBIT_COPILOT_BIN: '/x/copilot' },
      lookup,
      executable: (p) => p === '/x/claude',
    })
    expect(await detector.detect()).toEqual({ claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' })
    expect(lookup).not.toHaveBeenCalled()
  })

  it('maps the PATH lookup through for claude and agy: a path is installed, none is missing, a throw is unknown', async () => {
    const answers: Record<string, string | null | Error> = { claude: '/bin/claude', agy: new Error('lookup failed') }
    const lookup = vi.fn<Lookup>(async (c) => {
      const answer = answers[c]!
      if (answer instanceof Error) throw answer
      return answer
    })
    const detector = createAgentDetector({ env: {}, lookup, executable: () => true })
    expect(await detector.detect()).toEqual({ claude: 'installed', codex: 'installed', gemini: 'unknown', copilot: 'missing' })
    expect(lookup.mock.calls.map(([c]) => c).sort()).toEqual(['agy', 'claude', 'copilot'])

    answers['claude'] = null
    answers['agy'] = '/bin/agy'
    expect(await createAgentDetector({ env: {}, lookup, executable: () => true }).detect()).toEqual({
      claude: 'missing',
      codex: 'installed',
      gemini: 'installed',
      copilot: 'missing',
    })
  })

  it('looks claude and agy up on the PATH of its environment by default (the adopted terminal PATH at launch)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'orbit-detect-'))
    try {
      writeFileSync(join(d, 'agy'), '#!/bin/sh\n', { mode: 0o755 })
      const found = await createAgentDetector({ env: { PATH: d, ORBIT_CODEX_BIN: join(d, 'codex') } }).detect()
      expect(found).toEqual({ claude: 'missing', codex: 'missing', gemini: 'installed', copilot: 'missing' })
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('reads a found path that is not executable as missing', async () => {
    const detector = createAgentDetector({ env: {}, lookup: async () => '/bin/stub', executable: (p) => p === codexPath })
    expect(await detector.detect()).toEqual({ claude: 'missing', codex: 'installed', gemini: 'missing', copilot: 'missing' })
  })

  it('reads codex as installed exactly when its binary is executable, honoring ORBIT_CODEX_BIN', async () => {
    const seen: string[] = []
    const env = { ORBIT_CODEX_BIN: '/custom/codex' }
    const detector = createAgentDetector({
      env,
      lookup: async () => null,
      executable: (p) => {
        seen.push(p)
        return false
      },
    })
    expect((await detector.detect()).codex).toBe('missing')
    expect(seen).toContain(codexBinPath(env))
  })

  it('reads a lookup that throws as unknown', async () => {
    const detector = createAgentDetector({
      env: {},
      lookup: () => {
        throw new Error('lookup exploded')
      },
      executable: () => true,
    })
    expect(await detector.detect()).toEqual({ claude: 'unknown', codex: 'installed', gemini: 'unknown', copilot: 'unknown' })
  })

  it('runs the lookups in parallel', async () => {
    const started: string[] = []
    const release: (() => void)[] = []
    const lookup: Lookup = (c) =>
      new Promise((resolve) => {
        started.push(c)
        release.push(() => resolve(null))
      })
    const detecting = createAgentDetector({ env: {}, lookup, executable: () => false }).detect()
    await Promise.resolve()
    expect(started.sort()).toEqual(['agy', 'claude', 'copilot'])
    for (const r of release) r()
    await expect(detecting).resolves.toEqual(everyAgent('missing'))
  })

  it('caches: current() is null until detection finishes, a second detect() reuses it, detect(true) runs again', async () => {
    const lookup = vi.fn<Lookup>(async () => null)
    let executable = false
    const detector = createAgentDetector({ env: {}, lookup, executable: () => executable })
    expect(detector.current()).toBeNull()
    const first = await detector.detect()
    expect(detector.current()).toEqual(first)
    expect(lookup).toHaveBeenCalledTimes(3)

    await detector.detect()
    expect(lookup).toHaveBeenCalledTimes(3)

    // Everything got installed meanwhile: only a fresh detection sees it.
    lookup.mockImplementation(async () => '/bin/found')
    executable = true
    expect(await detector.detect()).toEqual(everyAgent('missing'))
    const fresh = await detector.detect(true)
    expect(lookup).toHaveBeenCalledTimes(6)
    expect(fresh).toEqual(everyAgent('installed'))
    expect(detector.current()).toEqual(fresh)
  })

  it('shares a detection already running with a plain detect(), instead of starting another', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const lookup = vi.fn<Lookup>(async () => {
      await gate
      return null
    })
    const detector = createAgentDetector({ env: {}, lookup, executable: () => false })
    const a = detector.detect()
    const b = detector.detect()
    release()
    expect(await a).toEqual(await b)
    expect(lookup).toHaveBeenCalledTimes(3)
  })

  it('a fresh check (Check again) during a running one starts its own, and the older answer never overwrites it', async () => {
    const releases: Array<() => void> = []
    // Each lookup answers what is installed when it is released: the first check started before the install.
    let installed = false
    const lookup = vi.fn<Lookup>(async () => {
      await new Promise<void>((r) => releases.push(r))
      return installed ? '/bin/agent' : null
    })
    const detector = createAgentDetector({ env: {}, lookup, executable: () => installed })
    const before = detector.detect()
    const again = detector.detect(true)
    expect(lookup).toHaveBeenCalledTimes(6)
    installed = true
    for (const release of releases.slice(3)) release()
    expect((await again).claude).toBe('installed')
    installed = false
    for (const release of releases.slice(0, 3)) release()
    // The older check finished last, yet answers its callers with the newer result, and the newer answer stays current.
    expect((await before).claude).toBe('installed')
    expect(detector.current()?.claude).toBe('installed')
    // A plain detect() after both answers from that newer result.
    expect((await detector.detect()).claude).toBe('installed')
  })

  it('an older check that finishes first waits for the newer one and answers with it, caching nothing stale', async () => {
    const releases: Array<() => void> = []
    let installed = false
    const lookup = vi.fn<Lookup>(async () => {
      await new Promise<void>((r) => releases.push(r))
      return installed ? '/bin/agent' : null
    })
    const detector = createAgentDetector({ env: {}, lookup, executable: () => installed })
    let beforeAnswer: string | null = null
    const before = detector.detect().then((d) => (beforeAnswer = d.claude))
    const again = detector.detect(true)
    for (const release of releases.slice(0, 3)) release()
    await new Promise((r) => setImmediate(r))
    // The older one is done looking but has not answered: the newer check is still out.
    expect(beforeAnswer).toBeNull()
    expect(detector.current()).toBeNull()
    installed = true
    for (const release of releases.slice(3)) release()
    expect((await again).claude).toBe('installed')
    await before
    expect(beforeAnswer).toBe('installed')
  })
})

describe('isExecutable', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'orbit-exec-'))

  it('is true for an executable file, false for a plain file, a missing path and a folder, whatever its mode', () => {
    const d = dir()
    try {
      const bin = join(d, 'agy')
      writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
      const plain = join(d, 'notes.txt')
      writeFileSync(plain, 'x', { mode: 0o644 })
      const folder = join(d, 'claude')
      mkdirSync(folder, { mode: 0o755 })
      expect(isExecutable(bin)).toBe(true)
      expect(isExecutable(plain)).toBe(false)
      expect(isExecutable(join(d, 'nothing'))).toBe(false)
      expect(isExecutable(folder)).toBe(false)
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('a folder as a binary override is missing to detection and refused by the binary checks', async () => {
    const d = dir()
    try {
      const env = { ORBIT_CLAUDE_BIN: d, ORBIT_GEMINI_BIN: d, ORBIT_CODEX_BIN: d }
      expect(await createAgentDetector({ env, lookup: async () => null }).detect()).toEqual(everyAgent('missing'))
      await expect(resolveGeminiBin(env)).rejects.toThrow(/Antigravity CLI not found at/)
      await expect(resolveClaudeBin(env)).rejects.toThrow(/claude not found at/)
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('installedClaudeBin', () => {
  it('is null when no claude is on the PATH, and rejects with why for an ORBIT_CLAUDE_BIN that is no claude', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'orbit-no-claude-'))
    try {
      expect(await installedClaudeBin({ PATH: empty })).toBeNull()
      await expect(installedClaudeBin({ PATH: empty, ORBIT_CLAUDE_BIN: join(empty, 'claude') })).rejects.toThrow(/claude not found at/)
      const bin = join(empty, 'claude')
      writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
      expect(await installedClaudeBin({ PATH: empty })).toBe(bin)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})
