import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { MODELS_REFRESH_MS, createModelService, loadModels, type ModelService } from '../../../src/main/models/service'
import { findModel, setDiscovered, type ModelInfo } from '../../../src/shared/models'
import type { CliProvider } from '../../../src/shared/types'

const luna: ModelInfo = { id: 'gpt-6-luna', provider: 'codex', label: 'GPT-6 Luna', current: true }
const sol: ModelInfo = { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', current: true, fast: true }
const opus: ModelInfo = { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', current: true }
const hydrogen: ModelInfo = { id: 'gemini-4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen', current: true }

type Fetcher = Mock<(signal: AbortSignal) => Promise<ModelInfo[]>>

/** A fetcher whose answers are queued lists (or errors), the last repeated, counting its calls. */
function fetcher(...answers: (ModelInfo[] | Error)[]) {
  let i = 0
  return vi.fn(async (_signal: AbortSignal): Promise<ModelInfo[]> => {
    const a = answers[Math.min(i++, answers.length - 1)]!
    if (a instanceof Error) throw a
    return a
  })
}

let dir: string
let file: string
let service: ModelService | null = null

function make(
  overrides: {
    visible?: CliProvider[]
    claude?: Fetcher
    codex?: Fetcher
    gemini?: Fetcher
    active?: () => boolean
    now?: () => number
    started?: boolean
    file?: string
  } = {},
) {
  const fetchers = { claude: overrides.claude ?? fetcher([opus]), codex: overrides.codex ?? fetcher([sol, luna]), gemini: overrides.gemini ?? fetcher([hydrogen]) }
  let visible: CliProvider[] = overrides.visible ?? ['claude', 'codex', 'gemini']
  const onChange = vi.fn()
  service = createModelService({
    visible: () => visible,
    fetchers,
    file: overrides.file ?? file,
    onChange,
    active: overrides.active,
    now: overrides.now,
  })
  if (overrides.started ?? true) service.start()
  return { service, fetchers, onChange, setVisible: (v: CliProvider[]) => (visible = v) }
}

const saved = () => JSON.parse(readFileSync(file, 'utf8')) as unknown
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-models-test-'))
  file = join(dir, 'models.json')
  warn.mockClear()
})
afterEach(async () => {
  await service?.stop()
  service = null
  setDiscovered({})
  rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

describe('createModelService', () => {
  it('reads every visible provider at start, saves the lists with when they were read and applies them to the catalog', async () => {
    const at = Date.parse('2026-12-07T12:00:00.000Z')
    const { service, onChange } = make({ started: false, now: () => at })
    service.start()
    await vi.waitFor(() => expect(saved()).toHaveProperty('readAt'))
    expect(onChange).toHaveBeenCalledTimes(3)
    expect(service.snapshot()).toEqual({ claude: [opus], codex: [sol, luna], gemini: [hydrogen] })
    expect(saved()).toEqual({ readAt: '2026-12-07T12:00:00.000Z', claude: [opus], codex: [sol, luna], gemini: [hydrogen] })
    expect(findModel('gpt-6-luna')?.label).toBe('GPT-6 Luna')
  })

  it('reads nothing at start when the saved lists are less than MODELS_REFRESH_MS old, and reads at once on Check again', async () => {
    const at = Date.parse('2026-12-07T12:00:00.000Z')
    writeFileSync(file, JSON.stringify({ readAt: new Date(at - MODELS_REFRESH_MS + 60_000).toISOString(), claude: [opus], codex: [luna], gemini: [hydrogen] }))
    const { service, fetchers, onChange } = make({ now: () => at })
    await new Promise((r) => setImmediate(r))
    expect(fetchers.claude).not.toHaveBeenCalled()
    expect(fetchers.codex).not.toHaveBeenCalled()
    expect(fetchers.gemini).not.toHaveBeenCalled()
    expect(service.snapshot()).toEqual({ claude: [opus], codex: [luna], gemini: [hydrogen] })
    // The window has had the saved lists since creation: start reads nothing, so it tells of nothing.
    expect(onChange).not.toHaveBeenCalled()

    // Check again (onAgentsChecked) reads every visible provider now, whatever the saved lists' age.
    await expect(service.refresh()).resolves.toEqual({ claude: [opus], codex: [sol, luna], gemini: [hydrogen] })
    expect(fetchers.codex).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('reads every visible provider at start when the saved lists are MODELS_REFRESH_MS old, or name no time', async () => {
    const at = Date.parse('2026-12-07T12:00:00.000Z')
    for (const readAt of [new Date(at - MODELS_REFRESH_MS).toISOString(), undefined]) {
      writeFileSync(file, JSON.stringify({ readAt, claude: [opus], codex: [luna], gemini: [hydrogen] }))
      const { service, fetchers } = make({ now: () => at })
      await vi.waitFor(() => expect(fetchers.gemini).toHaveBeenCalledTimes(1))
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
      expect(fetchers.codex).toHaveBeenCalledTimes(1)
      await service.stop()
    }
  })

  it('makes no change call at start when nothing visible has a list yet', () => {
    // A read that answers only when the service stops it.
    const claude = vi.fn((signal: AbortSignal) => new Promise<ModelInfo[]>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')))))
    const { onChange } = make({ visible: ['claude'], claude })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('makes no change call when a provider is hidden or shown again and its re-read changes nothing, its list kept throughout', async () => {
    const { service, fetchers, onChange, setVisible } = make({ visible: ['claude', 'codex'], codex: fetcher([sol, luna], [sol, luna], new Error('offline')) })
    await service.refresh()
    onChange.mockClear()
    setVisible(['claude'])
    await expect(service.visibilityChanged()).resolves.toEqual({ claude: [opus], codex: [sol, luna] })

    // Shown again: read now. Once with the same list, once failing; the window already has the list either way.
    for (const _ of [1, 2]) {
      setVisible(['claude', 'codex'])
      await expect(service.visibilityChanged()).resolves.toEqual({ claude: [opus], codex: [sol, luna] })
      setVisible(['claude'])
      await service.visibilityChanged()
    }
    expect(fetchers.codex).toHaveBeenCalledTimes(3)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('counts a full read where no provider answered as not done, so resume reads again', async () => {
    let at = Date.parse('2026-12-07T12:00:00.000Z')
    let online = false
    const codex = vi.fn(async (_signal: AbortSignal): Promise<ModelInfo[]> => {
      if (!online) throw new Error('offline')
      return [sol, luna]
    })
    const { service } = make({ now: () => at, visible: ['codex'], codex })
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(1))
    await new Promise((r) => setImmediate(r))

    at += 60_000
    online = true
    service.resume()
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(service.snapshot()).toEqual({ codex: [sol, luna] }))

    // That read answered: resume a minute later reads nothing.
    at += 60_000
    service.resume()
    await new Promise((r) => setImmediate(r))
    expect(codex).toHaveBeenCalledTimes(2)
  })

  it('reads at start only the visible providers with no saved list when the saved lists are fresh', async () => {
    const at = Date.parse('2026-12-07T12:00:00.000Z')
    writeFileSync(file, JSON.stringify({ readAt: new Date(at - 60_000).toISOString(), codex: [luna] }))
    const { fetchers } = make({ now: () => at, visible: ['claude', 'codex'] })
    await vi.waitFor(() => expect(fetchers.claude).toHaveBeenCalledTimes(1))
    expect(fetchers.codex).not.toHaveBeenCalled()
    expect(fetchers.gemini).not.toHaveBeenCalled()
  })

  it('saves the time of a full read even when no list changed, so the next launch reads nothing', async () => {
    let at = Date.parse('2026-12-07T12:00:00.000Z')
    const { service } = make({ now: () => at })
    await service.refresh()
    at += MODELS_REFRESH_MS
    await service.refresh()
    expect(saved()).toMatchObject({ readAt: new Date(at).toISOString() })
    await service.stop()

    at += 60_000
    const next = make({ now: () => at })
    await new Promise((r) => setImmediate(r))
    expect(next.fetchers.claude).not.toHaveBeenCalled()
  })

  it('saves no time for a full read where every provider failed, so the next launch reads again', async () => {
    const at = Date.parse('2026-12-07T12:00:00.000Z')
    writeFileSync(file, JSON.stringify({ codex: [luna] }))
    const offline = () => fetcher(new Error('offline'))
    const { service } = make({ now: () => at, visible: ['codex'], codex: offline() })
    await service.refresh()
    expect(saved()).toEqual({ codex: [luna] })
    await service.stop()

    const next = make({ now: () => at + 60_000, visible: ['codex'] })
    await vi.waitFor(() => expect(next.fetchers.codex).toHaveBeenCalledTimes(1))
  })

  it('a refresh that changes every provider publishes each as it lands, then saves when the full read started', async () => {
    const shared = await import('../../../src/shared/models')
    const apply = vi.spyOn(shared, 'setDiscovered')
    const fsAtomic = await import('../../../src/main/fsAtomic')
    const write = vi.spyOn(fsAtomic, 'writePrivateJson')
    try {
      const { service, onChange } = make({ started: false })
      apply.mockClear()
      service.start()
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(4))
      await new Promise((r) => setImmediate(r))
      expect(onChange).toHaveBeenCalledTimes(3)
      expect(apply).toHaveBeenCalledTimes(3)
      expect(apply).toHaveBeenLastCalledWith({ claude: [opus], codex: [sol, luna], gemini: [hydrogen] })
      expect(write).toHaveBeenCalledTimes(4)
      expect(write.mock.calls.at(-1)![1]).toMatchObject({ readAt: expect.any(String) })
      expect(write.mock.calls.slice(0, 3).every((c) => !('readAt' in (c[1] as object)))).toBe(true)
    } finally {
      apply.mockRestore()
      write.mockRestore()
    }
  })

  it('failed read keeps last list: the snapshot and file stay, with no second change call', async () => {
    const codex = fetcher([sol, luna], new Error('codex is not signed in.'))
    const { service, onChange } = make({ codex, visible: ['codex'] })
    await service.refresh()
    const before = readFileSync(file, 'utf8')
    onChange.mockClear()
    await expect(service.refresh()).resolves.toEqual({ codex: [sol, luna] })
    expect(codex).toHaveBeenCalledTimes(2)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(onChange).not.toHaveBeenCalled()
    expect(warn.mock.calls.flat().join('\n')).toContain('codex is not signed in.')
    expect(findModel('gpt-6-luna')).toBeDefined()
  })

  it('reads a list with no models as a failed read, never as the account losing every model', async () => {
    const claude = fetcher([opus], [])
    const { service } = make({ claude, visible: ['claude'] })
    await service.refresh()
    await expect(service.refresh()).resolves.toEqual({ claude: [opus] })
    expect(warn.mock.calls.flat().join('\n')).toMatch(/no models/)
  })

  it('makes no change call for a list that did not change', async () => {
    const { service, onChange } = make()
    await service.refresh()
    onChange.mockClear()
    await service.refresh()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('hidden provider not asked: only visible providers are read, and a hidden one keeps its saved list', async () => {
    writeFileSync(file, JSON.stringify({ codex: [luna] }))
    const { service, fetchers } = make({ visible: ['claude'] })
    await expect(service.refresh()).resolves.toEqual({ claude: [opus], codex: [luna] })
    expect(fetchers.codex).not.toHaveBeenCalled()
    expect(fetchers.gemini).not.toHaveBeenCalled()
    // The hidden provider's saved list still resolves its models in main.
    expect(findModel('gpt-6-luna')).toBeDefined()
  })

  it('loads the saved lists at creation, before any read, and findModel resolves their ids', () => {
    writeFileSync(file, JSON.stringify({ codex: [sol, luna] }))
    const { service, fetchers } = make({ started: false })
    expect(service.snapshot()).toEqual({ codex: [sol, luna] })
    expect(findModel('gpt-6-luna')).toMatchObject({ label: 'GPT-6 Luna', current: true })
    expect(fetchers.codex).not.toHaveBeenCalled()
  })

  it('loads a corrupt file as nothing saved, without throwing', () => {
    writeFileSync(file, '{ not json')
    const { service } = make({ started: false })
    expect(service.snapshot()).toEqual({})
    expect(findModel('gpt-6-luna')).toBeUndefined()
    expect(findModel('gpt-6.2-sol')).toBeDefined()
  })

  it('keeps only well-formed entries from a saved file', () => {
    writeFileSync(
      file,
      JSON.stringify({ codex: [luna, { id: 'gpt-x' }, { ...sol, provider: 'claude' }, 'junk'], claude: 'junk', gemini: [], other: [opus] }),
    )
    const { service } = make({ started: false })
    expect(service.snapshot()).toEqual({ codex: [luna] })
  })

  it('reads nothing before start nor after stop', async () => {
    const { service, fetchers } = make({ started: false })
    await service.refresh()
    expect(fetchers.claude).not.toHaveBeenCalled()
    service.start()
    await service.stop()
    fetchers.claude.mockClear()
    await service.refresh()
    expect(fetchers.claude).not.toHaveBeenCalled()
  })

  it('drops a read still in flight when stopped: its list never lands', async () => {
    let release!: (m: ModelInfo[]) => void
    const claude = vi.fn((_signal: AbortSignal) => new Promise<ModelInfo[]>((r) => (release = r)))
    const { service, onChange } = make({ claude, visible: ['claude'], started: false })
    service.start()
    await vi.waitFor(() => expect(claude).toHaveBeenCalledTimes(1))
    expect(claude.mock.calls[0]![0].aborted).toBe(false)
    const stopped = service.stop()
    expect(claude.mock.calls[0]![0].aborted).toBe(true)
    release([opus])
    await stopped
    expect(service.snapshot()).toEqual({})
    expect(onChange).not.toHaveBeenCalled()
  })

  it('reads a provider when it is shown, and keeps a hidden one in the snapshot', async () => {
    const { service, fetchers, onChange, setVisible } = make({ visible: ['claude', 'codex'] })
    await service.refresh()
    onChange.mockClear()
    fetchers.claude.mockClear()

    setVisible(['claude'])
    await expect(service.visibilityChanged()).resolves.toEqual({ claude: [opus], codex: [sol, luna] })
    expect(onChange).not.toHaveBeenCalled()

    setVisible(['claude', 'codex', 'gemini'])
    fetchers.codex.mockClear()
    await service.visibilityChanged()
    expect(fetchers.codex).toHaveBeenCalledTimes(1)
    expect(fetchers.gemini).toHaveBeenCalledTimes(1)
    expect(fetchers.claude).not.toHaveBeenCalled()
    expect(Object.keys(service.snapshot())).toEqual(['claude', 'codex', 'gemini'])
  })

  it('reads again every MODELS_REFRESH_MS while Orbit is in view, and catches up on resume after time out of view', async () => {
    vi.useFakeTimers()
    let now = Date.parse('2026-12-07T12:00:00.000Z')
    let active = true
    const { service, fetchers } = make({ visible: ['gemini'], active: () => active, now: () => now })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchers.gemini).toHaveBeenCalledTimes(1)

    now += MODELS_REFRESH_MS
    await vi.advanceTimersByTimeAsync(MODELS_REFRESH_MS)
    expect(fetchers.gemini).toHaveBeenCalledTimes(2)

    active = false
    now += MODELS_REFRESH_MS
    await vi.advanceTimersByTimeAsync(MODELS_REFRESH_MS)
    expect(fetchers.gemini).toHaveBeenCalledTimes(2)

    // Back in view a day after the last read: read now. Again at once: nothing more.
    active = true
    service.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchers.gemini).toHaveBeenCalledTimes(3)
    service.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchers.gemini).toHaveBeenCalledTimes(3)
  })
})

describe('codex-review round 1', () => {
  const fable: ModelInfo = { id: 'claude-fable-9-1', provider: 'claude', label: 'Fable 9.1', current: true }

  it('keeps a model the new list leaves out as not current, in memory and in models.json, so it still resolves after a reload', async () => {
    const claude = fetcher([opus, fable], [opus])
    const { service } = make({ claude, visible: ['claude'] })
    await service.refresh()
    expect(findModel('claude-fable-9-1')).toMatchObject({ current: true })
    await service.refresh()
    expect(service.snapshot().claude).toEqual([opus, { ...fable, current: false, retired: true }])
    expect(findModel('claude-fable-9-1')).toMatchObject({ label: 'Fable 9.1', current: false, retired: true })
    await service.stop()

    setDiscovered({})
    expect(findModel('claude-fable-9-1')).toBeUndefined()
    const next = make({ started: false })
    expect(next.service.snapshot().claude).toEqual([opus, { ...fable, current: false, retired: true }])
    expect(findModel('claude-fable-9-1')).toMatchObject({ current: false })
  })

  it('keeps a saved model the first read of this launch leaves out as not current', async () => {
    writeFileSync(file, JSON.stringify({ claude: [opus, fable] }))
    const { service } = make({ claude: fetcher([opus]), visible: ['claude'] })
    await service.refresh()
    expect(saved()).toMatchObject({ claude: [opus, { ...fable, current: false, retired: true }] })
    expect(findModel('claude-fable-9-1')).toMatchObject({ current: false })
  })

  it('gives the window every saved list whatever is visible, and before any read (no start: ORBIT_USAGE=0, smoke)', () => {
    writeFileSync(file, JSON.stringify({ codex: [luna], gemini: [hydrogen] }))
    const { service, setVisible } = make({ visible: [], started: false })
    expect(service.snapshot()).toEqual({ codex: [luna], gemini: [hydrogen] })
    setVisible(['claude'])
    expect(service.snapshot()).toEqual({ codex: [luna], gemini: [hydrogen] })
  })

  it('publishes each provider as its read lands: a stuck CLI holds back no other', async () => {
    const claude = vi.fn((signal: AbortSignal) => new Promise<ModelInfo[]>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')))))
    const { service, onChange } = make({ claude, visible: ['claude', 'codex'], started: false })
    service.start()
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    expect(service.snapshot()).toEqual({ codex: [sol, luna] })
    expect(saved()).toMatchObject({ codex: [sol, luna] })
    expect(findModel('gpt-6-luna')).toBeDefined()
    expect(claude).toHaveBeenCalledTimes(1)
  })

  it('counts a full read as answered only by its own reads, not by an overlapping read that answered', async () => {
    let at = Date.parse('2026-12-07T12:00:00.000Z')
    let failCodex!: (err: Error) => void
    const codex = vi.fn(
      (signal: AbortSignal) =>
        new Promise<ModelInfo[]>((_, reject) => {
          failCodex = reject
          signal.addEventListener('abort', () => reject(new Error('stopped')))
        }),
    )
    const { service, fetchers, setVisible } = make({ now: () => at, visible: ['codex'], codex, started: false })
    service.start()
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(1))
    // Gemini is shown while the full read waits on codex: its own read answers.
    setVisible(['codex', 'gemini'])
    await service.visibilityChanged()
    expect(fetchers.gemini).toHaveBeenCalledTimes(1)
    failCodex(new Error('offline'))
    await vi.waitFor(() => expect(warn.mock.calls.flat().join('\n')).toContain('offline'))
    await new Promise((r) => setImmediate(r))
    expect(saved()).not.toHaveProperty('readAt')

    at += 60_000
    service.resume()
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(2))
  })

  it('logs a models.json it cannot write, and still updates the catalog and the window', async () => {
    const blocker = join(dir, 'not-a-folder')
    writeFileSync(blocker, '')
    const { service, onChange } = make({ visible: ['codex'], file: join(blocker, 'models.json') })
    await service.refresh()
    expect(warn.mock.calls.flat().join('\n')).toContain('could not save the model lists')
    expect(onChange).toHaveBeenCalled()
    expect(service.snapshot()).toEqual({ codex: [sol, luna] })
    expect(findModel('gpt-6-luna')).toBeDefined()
  })
})

describe('codex-review round 2', () => {
  const fable: ModelInfo = { id: 'claude-fable-9-1', provider: 'claude', label: 'Fable 9.1', current: true }
  const olderFable: ModelInfo = { id: 'claude-fable-9', provider: 'claude', label: 'Fable 9', current: false }

  it('marks a model its provider stopped listing retired, in memory and models.json; an older one still listed is not, and one that comes back loses it', async () => {
    const claude = fetcher([opus, fable, olderFable], [opus, olderFable], [opus, fable, olderFable])
    const { service } = make({ claude, visible: ['claude'] })
    await service.refresh()
    expect(service.snapshot().claude).toEqual([opus, fable, olderFable])
    await service.refresh()
    const retired = { ...fable, current: false, retired: true }
    expect(service.snapshot().claude).toEqual([opus, olderFable, retired])
    expect(saved()).toMatchObject({ claude: [opus, olderFable, retired] })
    expect(findModel('claude-fable-9-1')).toMatchObject({ retired: true })
    expect(findModel('claude-fable-9')).not.toHaveProperty('retired')
    expect(loadModels(file).lists.claude).toEqual([opus, olderFable, retired])
    await service.refresh()
    expect(service.snapshot().claude).toEqual([opus, fable, olderFable])
    expect(findModel('claude-fable-9-1')).not.toHaveProperty('retired')
    expect(loadModels(file).lists.claude).toEqual([opus, fable, olderFable])
  })

  it("saves a Codex model's default effort and reads it back", async () => {
    const terra: ModelInfo = { ...sol, id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', defaultEffort: 'low' }
    const { service } = make({ codex: fetcher([terra]), visible: ['codex'] })
    await service.refresh()
    expect(saved()).toMatchObject({ codex: [terra] })
    expect(loadModels(file).lists.codex).toEqual([terra])
  })

  describe('the Claude Code version its list was read with', () => {
    const at = Date.parse('2026-12-07T12:00:00.000Z')
    const fresh = (claudeVersion?: string) =>
      writeFileSync(
        file,
        JSON.stringify({ readAt: new Date(at - 60_000).toISOString(), ...(claudeVersion ? { claudeVersion } : {}), claude: [opus], codex: [luna], gemini: [hydrogen] }),
      )

    it('reads no Claude list at start when the saved lists are fresh, whatever version they name', async () => {
      // A version read at start would start `claude --version` on every launch; the model menu's read reports it instead.
      for (const version of ['2.1.320', undefined]) {
        fresh(version)
        const { fetchers, service } = make({ now: () => at })
        await new Promise((r) => setImmediate(r))
        expect(fetchers.claude).not.toHaveBeenCalled()
        await service.stop()
      }
    })

    it('reads Claude when a version is reported for a list saved with none (saved by an older Orbit)', async () => {
      fresh()
      const { service, fetchers } = make({ now: () => at })
      await service.claudeVersionSeen('2.1.321')
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
    })

    it('reads Claude once when a new version is reported after start, and not again for the same one', async () => {
      fresh('2.1.320')
      const { service, fetchers } = make({ now: () => at })
      await new Promise((r) => setImmediate(r))
      expect(fetchers.claude).not.toHaveBeenCalled()
      await Promise.all([service.claudeVersionSeen('2.1.321'), service.claudeVersionSeen('2.1.321')])
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
      expect(saved()).toMatchObject({ claudeVersion: '2.1.321' })
      await service.claudeVersionSeen('2.1.321')
      await service.claudeVersionSeen(null)
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
      expect(fetchers.codex).not.toHaveBeenCalled()
    })

    it('saves the version reported beside the Claude list it read, also when the list did not change', async () => {
      fresh('2.1.320')
      const { service, fetchers } = make({ now: () => at })
      await service.claudeVersionSeen('2.1.321')
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
      expect(saved()).toMatchObject({ claudeVersion: '2.1.321', claude: [opus] })
      expect(loadModels(file, at).claudeVersion).toBe('2.1.321')
    })

    it('saves no version with a Claude list read before any version was reported', async () => {
      fresh('2.1.320')
      const { service, fetchers } = make({ now: () => at })
      await service.refresh(['claude'])
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
      expect(saved()).not.toHaveProperty('claudeVersion')
    })

    it('reads Claude at most once per reported version, though that read fails (signed out, offline)', async () => {
      fresh('2.1.320')
      const { service, fetchers } = make({ now: () => at, claude: fetcher(new Error('not signed in')) })
      await Promise.all([service.claudeVersionSeen('2.1.321'), service.claudeVersionSeen('2.1.321')])
      await service.claudeVersionSeen('2.1.321')
      await service.claudeVersionSeen('2.1.321')
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
      expect(saved()).toMatchObject({ claudeVersion: '2.1.320' })
    })

    it('reads Claude once more after a read in flight that started before a newer version was reported', async () => {
      fresh('2.1.320')
      let release!: (models: ModelInfo[]) => void
      let calls = 0
      const claude: Fetcher = vi.fn(async () => (++calls === 1 ? new Promise<ModelInfo[]>((r) => (release = r)) : [opus]))
      const { service } = make({ now: () => at, claude })
      const daily = service.refresh(['claude'])
      await vi.waitFor(() => expect(claude).toHaveBeenCalledTimes(1))
      const seen = [service.claudeVersionSeen('2.1.321'), service.claudeVersionSeen('2.1.321')]
      release([opus])
      await Promise.all([daily, ...seen])
      expect(claude).toHaveBeenCalledTimes(2)
      expect(saved()).toMatchObject({ claudeVersion: '2.1.321' })
      await service.claudeVersionSeen('2.1.321')
      expect(claude).toHaveBeenCalledTimes(2)
    })

    it('reads nothing for a reported version before start or after stop', async () => {
      fresh('2.1.320')
      const { service, fetchers } = make({ now: () => at, started: false })
      await service.claudeVersionSeen('2.1.321')
      expect(fetchers.claude).not.toHaveBeenCalled()
    })
  })
})

describe('loadModels', () => {
  it('reads a readAt in the future as missing', () => {
    const at = Date.parse('2026-12-07T12:00:00.000Z')
    writeFileSync(file, JSON.stringify({ readAt: new Date(at + 60_000).toISOString(), codex: [luna] }))
    expect(loadModels(file, at)).toEqual({ lists: { codex: [luna] }, readAt: 0 })
    writeFileSync(file, JSON.stringify({ readAt: new Date(at - 60_000).toISOString(), codex: [luna] }))
    expect(loadModels(file, at).readAt).toBe(at - 60_000)
  })

  it('drops a saved id listed twice, the first kept', () => {
    writeFileSync(file, JSON.stringify({ codex: [luna, { ...luna, label: 'Second' }, sol] }))
    expect(loadModels(file).lists).toEqual({ codex: [luna, sol] })
  })

  it('a service reads a future readAt as never read, and reads every visible provider at start', async () => {
    const at = Date.parse('2026-12-07T12:00:00.000Z')
    writeFileSync(file, JSON.stringify({ readAt: new Date(at + MODELS_REFRESH_MS).toISOString(), codex: [luna] }))
    const { fetchers } = make({ now: () => at, visible: ['codex'] })
    await vi.waitFor(() => expect(fetchers.codex).toHaveBeenCalledTimes(1))
  })
})

it('uses only live Copilot model reports, retains the default, and publishes each distinct list once', async () => {
  const { service, onChange, fetchers } = make({ visible: ['copilot'] })
  await service.refresh()
  const model: ModelInfo = { id: 'copilot:' + sol.id, label: sol.label, provider: 'copilot' }
  for (let i = 0; i < 10; i++) service.copilotModels([model])
  expect(service.snapshot().copilot?.map(m => m.id)).toEqual(['copilot-default', model.id])
  expect(findModel(model.id)?.provider).toBe('copilot')
  expect(findModel(sol.id)?.provider).toBe('codex')
  expect(onChange).toHaveBeenCalledTimes(1)
  for (const fetch of Object.values(fetchers)) expect(fetch).not.toHaveBeenCalled()
  service.copilotModels([])
  expect(findModel(model.id)?.retired).toBe(true)
  expect(loadModels(file, Date.now()).lists.copilot?.[0]?.id).toBe('copilot-default')
})
