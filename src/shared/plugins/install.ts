import type { PluginManifest, PluginSource } from './manifest'

export type PluginReleaseInfo = {
  source: PluginSource
  repository: string
  publisher: string
  url: string
  manifest: PluginManifest
}

export type InstalledPlugin = PluginReleaseInfo & {
  enabled: boolean
  rollbackVersion: string | null
}

export type PluginPreview = PluginReleaseInfo & {
  account?: string
  token: string
  action: 'install' | 'update' | 'installed'
}

export interface PluginSettingsBridge {
  list(): Promise<InstalledPlugin[]>
  inspect(url: string, pluginId?: string, useCli?: boolean): Promise<PluginPreview>
  cancel(): Promise<void>
  confirm(token: string): Promise<InstalledPlugin[]>
  setEnabled(id: string, enabled: boolean): Promise<InstalledPlugin[]>
  rollback(id: string): Promise<InstalledPlugin[]>
  remove(id: string): Promise<InstalledPlugin[]>
}

export function samePluginSource(left: PluginSource, right: PluginSource): boolean {
  return left.repositoryId === right.repositoryId && left.ownerId === right.ownerId && left.pluginId === right.pluginId
}

export function pluginKey(source: PluginSource): string {
  return `${source.repositoryId}:${source.ownerId}:${source.pluginId}`
}
