import type { SessionRef } from '../thread'
import type { PluginTheme } from './manifest'

export type PluginBounds = { x: number; y: number; width: number; height: number }
export interface PluginSurfaceBridge {
  onProjects?(cb: (event: import('./projects').ProjectNotice) => void): () => void
  open(requestId: string, plugin: string, theme: PluginTheme, session?: SessionRef): Promise<{ returnAvailable: boolean }>
  openReference(reference: import('./projects').HomeReference): Promise<void>
  layout(requestId: string, bounds: PluginBounds | null): Promise<void>
  close(requestId: string): Promise<void>
  returnToConversation(requestId: string): Promise<SessionRef | null>
}
