import { act, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { createFixtureBridge, sampleModels } from '../../src/renderer/fixtures/orbit.fixture'
import { ModelsProvider, useModels } from '../../src/renderer/state/useModels'
import { everyAgent } from '../../src/shared/agents'
import { findModel, MODELS_SHOWN_KEY } from '../../src/shared/models'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'

/** Prints what useModels gives, so each test reads it from the screen. */
function Probe() {
  const { version, shown } = useModels()
  return (
    <>
      <output aria-label="shown">{JSON.stringify(shown)}</output>
      <output aria-label="version">{version}</output>
      <output aria-label="luna">{findModel('gpt-6-luna')?.label ?? 'unknown'}</output>
    </>
  )
}

function setup(settings: Record<string, string> = {}) {
  const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings, models: sampleModels() })
  render(
    <ModelsProvider bridge={bridge}>
      <Probe />
    </ModelsProvider>,
  )
  return bridge
}

describe('useModels', () => {
  it('malformed models.shown reads as no overrides', async () => {
    setup({ [MODELS_SHOWN_KEY]: 'not json' })
    await waitFor(() => expect(screen.getByLabelText('luna')).toHaveTextContent('GPT-6 Luna'))
    expect(screen.getByLabelText('shown')).toHaveTextContent('{}')
  })

  it('reads stored overrides, and again when the setting changes', async () => {
    const bridge = setup({ [MODELS_SHOWN_KEY]: '{"gpt-6-sol":true,"bad":"x"}' })
    await waitFor(() => expect(screen.getByLabelText('shown')).toHaveTextContent('{"gpt-6-sol":true}'))
    await act(() => bridge.settings.set(MODELS_SHOWN_KEY, '{"gpt-6-astra":true}'))
    await waitFor(() => expect(screen.getByLabelText('shown')).toHaveTextContent('{"gpt-6-astra":true}'))
  })

  it("applies main's models to the catalog at start and on each models change", async () => {
    const bridge = setup()
    await waitFor(() => expect(screen.getByLabelText('luna')).toHaveTextContent('GPT-6 Luna'))
    const before = Number(screen.getByLabelText('version').textContent)
    act(() => bridge.setModels({ ...sampleModels(), codex: [{ id: 'gpt-6-luna', provider: 'codex', label: 'Luna Renamed', current: true }] }))
    await waitFor(() => expect(screen.getByLabelText('luna')).toHaveTextContent('Luna Renamed'))
    expect(Number(screen.getByLabelText('version').textContent)).toBeGreaterThan(before)
  })

  it('a pick made before the stored overrides are read merges onto them, never replacing them', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), models: sampleModels(), settings: { [MODELS_SHOWN_KEY]: '{"gpt-6-sol":true,"gpt-6-luna":false}' } })
    // The provider's first read of the checklist never answers; every later read does.
    const get = bridge.settings.get
    let held = false
    bridge.settings.get = (key) => (key === MODELS_SHOWN_KEY && !held ? ((held = true), new Promise<string | null>(() => {})) : get(key))
    let models!: ReturnType<typeof useModels>
    function Grab() {
      models = useModels()
      return null
    }
    render(
      <ModelsProvider bridge={bridge}>
        <Grab />
      </ModelsProvider>,
    )
    await waitFor(() => expect(held).toBe(true))
    // Both before the read: Astra (older) checked, then Sol (older) unchecked back to its default.
    await act(() => Promise.all([models.setShown('gpt-6-astra', true), models.setShown('gpt-6-sol', false)]))
    expect(JSON.parse((await get(MODELS_SHOWN_KEY))!)).toEqual({ 'gpt-6-luna': false, 'gpt-6-astra': true })
  })

  describe('checklist edits made while reads and writes are out', () => {
    /**
     * A bridge whose checklist writes wait until the test lets each go (the setting then changes and says so) or fails
     * it, and whose first read of the checklist waits too when `holdFirstRead` is set; every other read answers what is
     * stored.
     */
    function slowBridge(stored: Record<string, boolean>, holdFirstRead = false) {
      const store = new Map([[MODELS_SHOWN_KEY, JSON.stringify(stored)]])
      const listeners = new Set<(e: ChangeEvent) => void>()
      const writes: { value: string; ok(): void; fail(err: Error): void }[] = []
      // Reads of the checklist held (holdReads), each answering what was stored when it was asked, or failing.
      const held: { ok(): void; fail(): void }[] = []
      let holding = false
      let firstRead: (() => void) | null = null
      let reads = 0
      let discovered = sampleModels()
      const bridge = {
        models: { get: async () => discovered },
        settings: {
          get: (key: string) => {
            if (key !== MODELS_SHOWN_KEY) return Promise.resolve(store.get(key) ?? null)
            if (holdFirstRead && reads++ === 0) return new Promise<string | null>((r) => (firstRead = () => r(store.get(key) ?? null)))
            if (!holding) return Promise.resolve(store.get(key) ?? null)
            const value = store.get(key) ?? null
            return new Promise<string | null>((resolve, reject) => held.push({ ok: () => resolve(value), fail: () => reject(new Error('read failed')) }))
          },
          set: (key: string, value: string) =>
            new Promise<void>((resolve, reject) =>
              writes.push({
                value,
                ok: () => {
                  store.set(key, value)
                  resolve()
                  for (const l of listeners) l({ kind: 'settings', key })
                },
                fail: reject,
              }),
            ),
        },
        onChange: (cb: (e: ChangeEvent) => void) => {
          listeners.add(cb)
          return () => void listeners.delete(cb)
        },
      } as unknown as Pick<OrbitBridge, 'models' | 'settings' | 'onChange'>
      let models!: ReturnType<typeof useModels>
      function Grab() {
        models = useModels()
        return null
      }
      render(
        <ModelsProvider bridge={bridge}>
          <Probe />
          <Grab />
        </ModelsProvider>,
      )
      /** The `n`th write (from 0), once it has been asked. */
      const write = async (n: number) => {
        await waitFor(() => expect(writes.length).toBeGreaterThan(n))
        return writes[n]!
      }
      return {
        pick: (id: string, on: boolean) => {
          let done!: Promise<void>
          act(() => void (done = models.setShown(id, on)))
          return done
        },
        stored: () => JSON.parse(store.get(MODELS_SHOWN_KEY)!) as Record<string, boolean>,
        letWrite: async (n: number) => {
          const w = await write(n)
          await act(async () => w.ok())
        },
        failWrite: async (n: number, why: string) => {
          const w = await write(n)
          await act(async () => w.fail(new Error(why)))
        },
        letFirstRead: () => act(async () => firstRead!()),
        /** From now, every read of the checklist waits until the test answers or fails it (read). */
        holdReads: () => void (holding = true),
        /** The `n`th held read (from 0), once it has been asked: answered with what was stored when it was asked, or failed. */
        read: async (n: number, outcome: 'ok' | 'fail' = 'ok') => {
          await waitFor(() => expect(held.length).toBeGreaterThan(n))
          await act(async () => held[n]![outcome]())
        },
        /** Main discovers `models` and says so. */
        discover: (models: ReturnType<typeof sampleModels>) =>
          act(async () => {
            discovered = models
            for (const l of listeners) l({ kind: 'models' })
          }),
      }
    }
    const shown = () => JSON.parse(screen.getByLabelText('shown').textContent!) as Record<string, boolean>
    const settled = () => waitFor(() => expect(screen.getByLabelText('luna')).toHaveTextContent('GPT-6 Luna'))

    it('a pick made before the first read stays shown when that read lands', async () => {
      const ui = slowBridge({ 'gpt-6-luna': false }, true)
      const a = ui.pick('gpt-6-astra', true)
      expect(shown()).toEqual({ 'gpt-6-astra': true })
      await ui.letFirstRead()
      expect(shown()).toEqual({ 'gpt-6-luna': false, 'gpt-6-astra': true })
      await ui.letWrite(0)
      await a
      expect(ui.stored()).toEqual({ 'gpt-6-luna': false, 'gpt-6-astra': true })
      expect(shown()).toEqual({ 'gpt-6-luna': false, 'gpt-6-astra': true })
    })

    it('a read landing between picks drops none of them, and no later write writes over an earlier pick', async () => {
      const ui = slowBridge({})
      await settled()
      const a = ui.pick('gpt-6-astra', true)
      const b = ui.pick('gpt-6-sol', true)
      // The first write lands, and the read it sets off shows it while the second is still out.
      await ui.letWrite(0)
      await waitFor(() => expect(ui.stored()).toEqual({ 'gpt-6-astra': true }))
      await act(async () => {})
      expect(shown()).toEqual({ 'gpt-6-astra': true, 'gpt-6-sol': true })
      const c = ui.pick('gpt-6.1-sol', true)
      expect(shown()).toEqual({ 'gpt-6-astra': true, 'gpt-6-sol': true, 'gpt-6.1-sol': true })
      await ui.letWrite(1)
      await ui.letWrite(2)
      await Promise.all([a, b, c])
      expect(ui.stored()).toEqual({ 'gpt-6-astra': true, 'gpt-6-sol': true, 'gpt-6.1-sol': true })
      await waitFor(() => expect(shown()).toEqual({ 'gpt-6-astra': true, 'gpt-6-sol': true, 'gpt-6.1-sol': true }))
    })

    it('unchecking then checking a model again, both written before any read shows them, leaves it shown', async () => {
      const ui = slowBridge({})
      await settled()
      ui.holdReads()
      // Luna is current: unchecked, then checked back to its default before either write is read back.
      const a = ui.pick('gpt-6-luna', false)
      const b = ui.pick('gpt-6-luna', true)
      expect(shown()).toEqual({})
      await ui.read(0) // the first write's own read
      await ui.letWrite(0) // stored {luna: false}; its reread (held read 1) waits
      await ui.read(2) // the second write's own read
      await ui.letWrite(1) // stored {}; its reread is held read 3
      await Promise.all([a, b])
      await ui.read(3)
      await ui.read(1) // the stale read lands last
      expect(ui.stored()).toEqual({})
      expect(shown()).toEqual({})
    })

    it("a pick whose write's read back fails ends with its write, so a later pick on the same model shows", async () => {
      const ui = slowBridge({})
      await settled()
      ui.holdReads()
      // Sol (older) checked: written, but the read it sets off fails.
      const a = ui.pick('gpt-6-sol', true)
      await ui.read(0)
      await ui.letWrite(0)
      await a
      await ui.read(1, 'fail')
      expect(shown()).toEqual({ 'gpt-6-sol': true })
      // Then unchecked: written and read back.
      const b = ui.pick('gpt-6-sol', false)
      expect(shown()).toEqual({})
      await ui.read(2)
      await ui.letWrite(1)
      await b
      await ui.read(3)
      expect(ui.stored()).toEqual({})
      expect(shown()).toEqual({})
    })

    it("a pick whose model turns current between its write and the read back ends as any other", async () => {
      const ui = slowBridge({})
      await settled()
      ui.holdReads()
      const a = ui.pick('gpt-6-sol', true)
      await ui.read(0)
      await ui.letWrite(0)
      await a
      // Discovery now lists GPT-6 Sol as current before the read back lands.
      const models = sampleModels()
      await ui.discover({ ...models, codex: models.codex!.map((m) => (m.id === 'gpt-6-sol' ? { ...m, current: true } : m)) })
      await waitFor(() => expect(findModel('gpt-6-sol')?.current).toBe(true))
      await ui.read(1)
      // What is stored shows as is: the stored override, no pick laid over it.
      expect(ui.stored()).toEqual({ 'gpt-6-sol': true })
      expect(shown()).toEqual({ 'gpt-6-sol': true })
    })

    it('a write that fails takes back only its own pick, and rejects with why', async () => {
      const ui = slowBridge({})
      await settled()
      const a = ui.pick('gpt-6-astra', true)
      const b = ui.pick('gpt-6-sol', true)
      const failed = expect(a).rejects.toThrow('disk full')
      await ui.failWrite(0, 'disk full')
      await failed
      expect(shown()).toEqual({ 'gpt-6-sol': true })
      // The next write leaves the failed pick out.
      await ui.letWrite(1)
      await b
      expect(ui.stored()).toEqual({ 'gpt-6-sol': true })
      await waitFor(() => expect(shown()).toEqual({ 'gpt-6-sol': true }))
    })
  })

  it('outside a provider: no overrides, and setShown rejects', async () => {
    let models!: ReturnType<typeof useModels>
    function Grab() {
      models = useModels()
      return null
    }
    render(<Grab />)
    expect(models.shown).toEqual({})
    await expect(models.setShown('gpt-6-sol', true)).rejects.toThrow()
  })
})
