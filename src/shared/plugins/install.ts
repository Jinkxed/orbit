import type { PluginManifest, PluginSource } from './manifest'

export type PluginReleaseInfo = {
  source: PluginSource
  repository: string
  publisher: string
  url: string
  manifest: PluginManifest
}

export type PluginAccess = { source: string; approvalRevision: string }

export function isPluginApprovalRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}:[0-9]{1,16}$/.test(value)
}

export const keychainUnavailable = 'Unlock Keychain and try again.'

export type PluginTrustMode = 'local' | 'signed'
export type PluginTrustStatus = { status: 'local' | 'signed' | 'required' | 'revoked'; changes: string[] }

export type InstalledPlugin = PluginReleaseInfo & {
  trust?: PluginTrustStatus
  enabled: boolean
  rollbackVersion: string | null
  hasSavedConnectorData: boolean
  approvalRevision?: string
}

export type PluginPreview = PluginReleaseInfo & {
  account?: string
  token: string
  action: 'install' | 'update' | 'installed' | 'review'
  trust?: PluginTrustStatus
}

export interface PluginSettingsBridge {
  list(): Promise<InstalledPlugin[]>
  inspectRelease(url: string, installationKey?: string, useCli?: boolean): Promise<PluginPreview>
  reviewInstalled(id: string): Promise<PluginPreview>
  cancel(): Promise<void>
  confirm(token: string, mode?: PluginTrustMode): Promise<InstalledPlugin[]>
  revokeTrust(id: string): Promise<InstalledPlugin[]>
  retryTrust(id: string): Promise<InstalledPlugin[]>
  setEnabled(id: string, enabled: boolean): Promise<InstalledPlugin[]>
  rollback(id: string): Promise<InstalledPlugin[]>
  remove(id: string, retain?: boolean): Promise<InstalledPlugin[]>
}

export function samePluginSource(left: PluginSource, right: PluginSource): boolean {
  return left.repositoryId === right.repositoryId && left.ownerId === right.ownerId && left.pluginId === right.pluginId
}

export function isPluginKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 98 &&
    /^[1-9][0-9]{0,15}:[1-9][0-9]{0,15}:[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) &&
    value.split(':')[2]!.length <= 64
}

export function pluginKey(source: PluginSource): string {
  return `${source.repositoryId}:${source.ownerId}:${source.pluginId}`
}
