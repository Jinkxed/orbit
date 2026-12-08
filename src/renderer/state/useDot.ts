import { createContext, createElement, useCallback, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import { DOT_ENABLED_KEY, type DotStatus } from '../../shared/dot'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useBridgeRead } from './useBridgeRead'

export interface Dot {
  /** Where the ChatGPT dot stands (dot.status()); null until read, and outside a DotProvider. */
  status: DotStatus | null
  /** Looks for the dot again (Try again); answers where it stands then, which `status` shows too once main announces it. */
  refresh(): Promise<DotStatus>
  /** Stores whether the dot is on (setup's "Do you already have a ChatGPT dot?"). Rejects when the write fails. */
  setEnabled(on: boolean): Promise<void>
}

const unavailable = async (): Promise<never> => Promise.reject(new Error('The dot is not available here'))

/** Outside a provider (a control rendered on its own): no dot. */
const NO_DOT: Dot = { status: null, refresh: unavailable, setEnabled: unavailable }

const DotContext = createContext<Dot>(NO_DOT)

const dotChanged = (e: ChangeEvent) => e.kind === 'dot' || (e.kind === 'settings' && e.key === DOT_ENABLED_KEY)

/**
 * Holds the dot's status for every surface under it (the new-session pickers, Settings > Experimental, setup): read at
 * once, and again on every dot change event and each write of `dot.enabled` (useBridgeRead: only the newest read lands,
 * and a read that fails keeps what showed). Try again's look lands the same way: main announces each status it settles
 * on.
 */
export function DotProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'dot' | 'settings' | 'onChange'>; children: ReactNode }) {
  const read = useCallback(() => bridge.dot.status(), [bridge])
  const status = useBridgeRead(bridge.onChange, read, dotChanged)
  const refresh = useCallback(() => bridge.dot.refresh(), [bridge])
  const setEnabled = useCallback((on: boolean) => bridge.settings.set(DOT_ENABLED_KEY, on ? 'on' : 'off'), [bridge])
  const value = useMemo(() => ({ status, refresh, setEnabled }), [status, refresh, setEnabled])
  return createElement(DotContext.Provider, { value }, children)
}

/** The dot's status, from the nearest DotProvider. */
export function useDot(): Dot {
  return useContext(DotContext)
}
