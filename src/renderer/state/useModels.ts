import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { findModel, modelKey, MODELS_SHOWN_KEY, parseShown, providerCatalog, setDiscovered, withModelShown } from '../../shared/models'
import { foundMissing } from '../../shared/agents'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useBridgeRead } from './useBridgeRead'
import { useAgents } from './useAgents'

export interface Models {
  /**
   * Goes up each time main's discovered models are applied to the shared catalog (setDiscovered), so whatever reads the
   * catalog under the provider renders again.
   */
  version: number
  /** Chad's checklist overrides (`models.shown`): model key to shown or not, only where he changed the default. */
  shown: Record<string, boolean>
  /**
   * Shows or hides a model in pickers, at once, and stores it. A choice that matches the model's default (current models
   * shown, older ones not) drops its override, so the model follows the default again. Each pick is stored over the
   * overrides as read when its write goes, after the picks made before it, never in place of them. Rejects when that
   * read or write fails, and then the checklist takes back that pick alone.
   */
  setShown(id: string, on: boolean): Promise<void>
}

const NO_OVERRIDES: Record<string, boolean> = {}

/** Outside a provider (a control rendered on its own): the built-in list, no overrides, nothing to store. */
const NO_MODELS: Models = {
  version: 0,
  shown: NO_OVERRIDES,
  setShown: async () => Promise.reject(new Error('Models are not available here')),
}

const ModelsContext = createContext<Models>(NO_MODELS)

const modelsChanged = (e: ChangeEvent) => e.kind === 'models'
const shownChanged = (e: ChangeEvent) => e.kind === 'settings' && e.key === MODELS_SHOWN_KEY

/** A checklist pick not written yet, shown over the stored overrides until its write answers. */
interface ShownPick {
  id: string
  on: boolean
}

/** A read of the stored overrides, with its place among the reads (`seq`, counting up as they are asked). */
interface StoredRead {
  seq: number
  shown: Record<string, boolean>
}

/** The overrides a write stored, which stand until a read asked after it answers (`after`: the last read asked then). */
interface Written {
  after: number
  shown: Record<string, boolean>
}

/**
 * Applies the models main discovered to the shared catalog, once for every surface under it: at once, then on each
 * `models` change (useBridgeRead). Reads Chad's checklist overrides the same way, again whenever that setting changes.
 * Picks show at once, in the order made, over the stored overrides, each until its write answers: a write that lands
 * shows what it stored until a read asked after it answers, and one that fails takes its pick back. So no pick outlives
 * its own write, whatever the reads around it do (one asked before the write answering after it, or one that fails).
 * Writes go one at a time in that order, each the overrides read just then with the picks up to its own laid over them,
 * so a read landing between picks drops none, and no write puts back what an earlier one changed.
 */
export function ModelsProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'models' | 'settings' | 'onChange'>; children: ReactNode }) {
  const models = useBridgeRead(bridge.onChange, bridge.models.get, modelsChanged)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (!models) return
    setDiscovered(models)
    setVersion((v) => v + 1)
  }, [models])

  const readShown = useCallback(async () => parseShown(await bridge.settings.get(MODELS_SHOWN_KEY)), [bridge])
  // The reads asked so far, so a write knows which of them may have read before it landed.
  const reads = useRef(0)
  const readCounted = useCallback(async (): Promise<StoredRead> => {
    const seq = ++reads.current
    return { seq, shown: await readShown() }
  }, [readShown])
  const stored = useBridgeRead(bridge.onChange, readCounted, shownChanged)
  const [written, setWritten] = useState<Written | null>(null)
  // The picks not written yet, in the order made; the ref is the same list, for a write to read without waiting on a render.
  const [picks, setPicks] = useState<ShownPick[]>([])
  const pending = useRef<ShownPick[]>([])
  const update = useCallback((next: (all: ShownPick[]) => ShownPick[]) => {
    pending.current = next(pending.current)
    setPicks(pending.current)
  }, [])
  const { hidden, detected, stored: preferred, saved } = useAgents()
  const claudeUnavailable = hidden.includes('claude') || foundMissing(detected, 'claude')
  const geminiUnavailable = hidden.includes('gemini') || foundMissing(detected, 'gemini')
  const geminiDefault = preferred === 'gemini' && !geminiUnavailable ? saved?.model : undefined
  const shown = useMemo(() => {
    const base = written && (!stored || stored.seq <= written.after) ? written.shown : (stored?.shown ?? NO_OVERRIDES)
    const overrides = picks.reduce((all, p) => withModelShown(all, p.id, p.on), base)
    if (geminiUnavailable || (!claudeUnavailable && !geminiDefault)) return overrides
    const savedGeminiModel = findModel(geminiDefault, 'gemini')
    const defaults = providerCatalog('gemini').flatMap((model): [string, true][] => {
      const key = modelKey(model.id, 'gemini')
      if (key === model.id || model.retired || overrides[key] !== undefined || overrides[model.id] === false) return []
      // An old saved Gemini default names its route via agent.preferred. With no usable Claude CLI, offer current cloud models.
      return model === savedGeminiModel || (claudeUnavailable && model.current !== false) ? [[key, true]] : []
    })
    return defaults.length ? { ...overrides, ...Object.fromEntries(defaults) } : overrides
  // version stands for the catalog read by providerCatalog and findModel.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picks, stored, written, claudeUnavailable, geminiUnavailable, geminiDefault, version])

  // The last write asked, which the next one waits on.
  const writes = useRef<Promise<unknown>>(Promise.resolve())
  const setShown = useCallback(
    (id: string, on: boolean) => {
      const mine: ShownPick = { id, on }
      update((all) => [...all, mine])
      const write = writes.current.then(async () => {
        try {
          // The picks up to this one (each later one has its own write), over the overrides stored now.
          const upTo = pending.current.slice(0, pending.current.indexOf(mine) + 1)
          const next = upTo.reduce((all, p) => withModelShown(all, p.id, p.on), await readShown())
          await bridge.settings.set(MODELS_SHOWN_KEY, JSON.stringify(next))
          setWritten({ after: reads.current, shown: next })
        } finally {
          update((all) => all.filter((p) => p !== mine))
        }
      })
      writes.current = write.catch(() => {})
      return write
    },
    [bridge, readShown, update],
  )

  const value = useMemo(() => ({ version, shown, setShown }), [version, shown, setShown])
  return createElement(ModelsContext.Provider, { value }, children)
}

/** The discovered catalog's version and Chad's checklist, from the nearest ModelsProvider. */
export function useModels(): Models {
  return useContext(ModelsContext)
}
