import { createContext, createElement, useCallback, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import { onUnlessOff } from '../../shared/onOff'
import { OPENROUTER_SHOWN_KEY, openRouterOffered, type OpenRouterStatus } from '../../shared/openrouter'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useBridgeRead } from './useBridgeRead'

export interface OpenRouter {
  /** Where OpenRouter stands (openrouter.status()): the key's source and spend; null until read, and outside a provider. */
  status: OpenRouterStatus | null
  /** Whether Chad hid OpenRouter (Settings > Providers' Show off: `openrouter.shown` is 'off'). */
  hidden: boolean
  /** Whether its models are offered in pickers: a key, and not hidden (openRouterOffered). */
  offered: boolean
  /** Reads the key's spend again; `status` shows it once main announces it. Rejects when the read fails. */
  refresh(): Promise<OpenRouterStatus>
  /** Checks and saves a key; rejects with why, saving nothing, when it does not look like one or OpenRouter refuses it. */
  saveKey(key: string): Promise<OpenRouterStatus>
  /** Removes the saved key (the shell's OPENROUTER_API_KEY, when set, is used again). */
  removeKey(): Promise<OpenRouterStatus>
  /** Stores whether OpenRouter shows. Rejects when the write fails. */
  setHidden(hidden: boolean): Promise<void>
}

const unavailable = async (): Promise<never> => Promise.reject(new Error('OpenRouter is not available here'))

/** Outside a provider (a control rendered on its own): no key, nothing offered. */
const NO_OPENROUTER_HERE: OpenRouter = {
  status: null,
  hidden: false,
  offered: false,
  refresh: unavailable,
  saveKey: unavailable,
  removeKey: unavailable,
  setHidden: unavailable,
}

const OpenRouterContext = createContext<OpenRouter>(NO_OPENROUTER_HERE)

const statusChanged = (e: ChangeEvent) => e.kind === 'openrouter'
const shownChanged = (e: ChangeEvent) => e.kind === 'settings' && e.key === OPENROUTER_SHOWN_KEY

/**
 * Holds OpenRouter's status and Show for every surface under it (the pickers, Settings > Providers), as DotProvider holds
 * the dot's: the status read at once and again on every `openrouter` change event (a save, a removal, a spend read), the
 * Show setting at once and on each write of it (useBridgeRead: only the newest read lands, a failed read keeps what
 * showed). It is on unless turned off (onUnlessOff).
 */
export function OpenRouterProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'openrouter' | 'settings' | 'onChange'>; children: ReactNode }) {
  const readStatus = useCallback(() => bridge.openrouter.status(), [bridge])
  const status = useBridgeRead(bridge.onChange, readStatus, statusChanged)
  const readHidden = useCallback(async () => !onUnlessOff(await bridge.settings.get(OPENROUTER_SHOWN_KEY)), [bridge])
  const hidden = useBridgeRead(bridge.onChange, readHidden, shownChanged) ?? false
  const refresh = useCallback(() => bridge.openrouter.refresh(), [bridge])
  const saveKey = useCallback((key: string) => bridge.openrouter.saveKey(key), [bridge])
  const removeKey = useCallback(() => bridge.openrouter.removeKey(), [bridge])
  const setHidden = useCallback((next: boolean) => bridge.settings.set(OPENROUTER_SHOWN_KEY, next ? 'off' : 'on'), [bridge])
  const value = useMemo(
    () => ({ status, hidden, offered: openRouterOffered(status, hidden), refresh, saveKey, removeKey, setHidden }),
    [status, hidden, refresh, saveKey, removeKey, setHidden],
  )
  return createElement(OpenRouterContext.Provider, { value }, children)
}

/** OpenRouter's status, Show and key actions, from the nearest OpenRouterProvider. */
export function useOpenRouter(): OpenRouter {
  return useContext(OpenRouterContext)
}
