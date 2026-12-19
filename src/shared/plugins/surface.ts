import type { SessionRef } from '../thread'
import type { PluginTheme } from './manifest'

export type PluginBounds = { x: number; y: number; width: number; height: number }
export interface PluginSurfaceBridge {
  open(requestId: string, plugin: string, theme: PluginTheme, session?: SessionRef): Promise<{ returnAvailable: boolean }>
  layout(requestId: string, bounds: PluginBounds | null): Promise<void>
  close(requestId: string): Promise<void>
  returnToConversation(requestId: string): Promise<SessionRef | null>
}
