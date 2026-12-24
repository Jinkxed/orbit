import { satisfies } from 'semver'
import { officialPlugins } from './catalog'
import { pluginKey, type InstalledPlugin, type PluginReleaseInfo, type PluginTrustStatus } from './install'
import { hasOutdatedPluginGrants, ORBIT_PLUGIN_API_VERSION, type PluginManifest, type PluginSource } from './manifest'

export type PluginDiscoveryState = 'available' | 'installed' | 'disabled' | 'incompatible' | 'enabled' | 'setup' | 'revoked'

/** A local view is installed. A connector is enabled once its plugin approval is verified. */
export function pluginInstallationState(manifest: PluginManifest, enabled: boolean,
  trust: () => PluginTrustStatus['status'] | undefined): PluginDiscoveryState {
  if (hasOutdatedPluginGrants(manifest.grants) || !satisfies(ORBIT_PLUGIN_API_VERSION, manifest.orbitApi) ||
      !!manifest.grants !== !!manifest.connector) return 'incompatible'
  if (!enabled) return 'disabled'
  if (!manifest.grants) return 'installed'
  const status = trust()
  if (status === 'revoked') return 'revoked'
  return status === 'local' || status === 'signed' ? 'enabled' : 'setup'
}

/** Classify the installer's trusted UI snapshot. Connector availability is checked at activation. */
export function pluginDiscoveryState(installation?: InstalledPlugin): PluginDiscoveryState {
  if (!installation) return 'available'
  if (installation.trust?.status === 'revoked') return 'revoked'
  return pluginInstallationState(installation.manifest, installation.enabled, () => installation.trust?.status)
}

export function isPublicPluginRelease(release: PluginReleaseInfo): boolean {
  return !release.privateRelease && release.source.pluginId === release.manifest.id
}

const validatedPurposes = [
  {
    kind: 'tab',
    label: 'Plugin tab',
    summary: 'Open the installed plugin in an Orbit tab.',
    keywords: 'plugin tab tabs',
  },
  {
    kind: 'session-action',
    label: 'Home session action',
    summary: 'Open the installed plugin from a session on Home.',
    keywords: 'home action actions menu',
  },
] as const

type OfficialPurpose = typeof officialPlugins[number]['purposes'][number]
type Purpose = OfficialPurpose | typeof validatedPurposes[number]

export type PluginPurposeMatch = {
  kind: Purpose['kind']
  label: string
  summary: string
  source: PluginSource
  state: PluginDiscoveryState
  official: boolean
}

/** Uses only host-written text and validated public installation snapshots supplied by the trusted UI.
 * Each validated manifest declares a tab and a Home action. Connector purposes require a catalog entry. */
export function rankPluginPurposes(query: string, installations: readonly InstalledPlugin[] = []): PluginPurposeMatch[] {
  const words = new Set(query.slice(0, 512).toLowerCase().match(/[\p{L}\p{N}]+/gu))
  if (!words.size) return []

  function score(purposes: readonly Purpose[]) {
    return purposes.flatMap(({ keywords, kind, label, summary }) => {
      const relevance = keywords.split(' ').filter(word => words.has(word)).length
      return relevance ? [{ kind, label, summary, relevance }] : []
    })
  }
  const validated = score(validatedPurposes)
  const catalog = officialPlugins.map(({ source, purposes }) => ({ source, scored: score(purposes) }))
  if (!validated.length && !catalog.some(({ scored }) => scored.length)) return []

  const publicInstalls = new Map(installations.filter(isPublicPluginRelease).map(plugin => [pluginKey(plugin.source), plugin]))
  const matches: { match: PluginPurposeMatch; relevance: number; active: boolean }[] = []
  function add(source: PluginSource, scored: ReturnType<typeof score>, installation: InstalledPlugin | undefined, official: boolean) {
    if (!scored.length) return
    const state = pluginDiscoveryState(installation)
    const active = state === 'enabled' || state === 'installed'
    for (const { relevance, kind, label, summary } of scored) {
      matches.push({ match: { source: { ...source }, kind, label, summary, official, state }, relevance, active })
    }
  }
  for (const { source, scored } of catalog) {
    const key = pluginKey(source)
    add(source, scored, publicInstalls.get(key), true)
    publicInstalls.delete(key)
  }
  if (validated.length) {
    for (const installation of publicInstalls.values()) add(installation.source, validated, installation, false)
  }

  return matches.sort((a, b) => Number(b.active) - Number(a.active) || b.relevance - a.relevance)
    .map(({ match }) => match)
}
