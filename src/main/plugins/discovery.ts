import { officialPlugin } from '../../shared/plugins/catalog'
import { isPublicPluginRelease, pluginInstallationState, type PluginDiscoveryState } from '../../shared/plugins/discovery'
import { pluginKey, samePluginSource } from '../../shared/plugins/install'
import type { PluginSource } from '../../shared/plugins/manifest'
import type { PluginStore } from '../store/plugins'
import { approvalStatus } from './repositoryTrust'

/** One exact public installation lookup. The result describes plugin approval, independent of any connector account. */
export function officialPluginState(store: PluginStore, source: PluginSource): PluginDiscoveryState {
  const listing = officialPlugin(source)
  if (!listing) return 'available'
  const row = store.get(pluginKey(listing.source))
  if (!row || !samePluginSource(row.active.source, listing.source) || !isPublicPluginRelease(row.active)) return 'available'
  if (row.approval?.kind === 'revoked') return 'revoked'
  return pluginInstallationState(row.active.manifest, row.enabled, () => approvalStatus(store.db, row).status)
}
