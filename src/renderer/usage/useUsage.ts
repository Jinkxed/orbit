import { createContext, createElement, useCallback, useContext } from 'react'
import type { ReactNode } from 'react'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import type { UsageSnapshot } from '../../shared/usage'
import { useBridgeRead } from '../state/useBridgeRead'

const isUsage = (e: ChangeEvent): boolean => e.kind === 'usage'

/** Null outside a UsageProvider, and inside one until its first read answers. */
const UsageContext = createContext<UsageSnapshot | null>(null)

/**
 * Reads every visible provider's usage, as main last read it, once for everything under it (the usage corner, Settings'
 * Providers tab): at once, then on each usage broadcast, which main also sends after hiding or showing a provider and
 * after a fresh detection. Only the newest read lands; a read that fails keeps what showed.
 */
export function UsageProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'usage' | 'onChange'>; children: ReactNode }) {
  const read = useCallback(() => bridge.usage.get(), [bridge])
  const usage = useBridgeRead(bridge.onChange, read, isUsage)
  return createElement(UsageContext.Provider, { value: usage }, children)
}

/** Every visible provider's usage from the nearest UsageProvider: null until its first read answers, and outside one. */
export function useUsage(): UsageSnapshot | null {
  return useContext(UsageContext)
}
