import { isDeepStrictEqual } from 'node:util'
import type { InstalledPlugin, PluginReleaseInfo, PluginTrustStatus } from '../../shared/plugins/install'
import { pluginKey, samePluginSource } from '../../shared/plugins/install'
import { pluginApprovalRevision, type PluginInstallation, type PluginStore, type VerifiedBundle } from '../store/plugins'
import { readPluginArchive } from './archive'

export function releaseInfo({ source, repository, publisher, url, manifest }: VerifiedBundle): PluginReleaseInfo {
  return { source, repository, publisher, url, manifest }
}

export function listInstallations(store: PluginStore, trust: (row: PluginInstallation) => PluginTrustStatus): InstalledPlugin[] {
  return store.list().map(row => ({
    ...releaseInfo(row.active), enabled: row.enabled, rollbackVersion: row.previous?.manifest.version ?? null,
    hasSavedConnectorData: store.hasSavedConnectorData(row.active.source),
    ...(row.active.manifest.grants && {
      trust: trust(row),
      approvalRevision: pluginApprovalRevision(store.db, row.active),
    }),
  }))
}

export async function verifyStored(store: PluginStore, bundle: VerifiedBundle) {
  const { manifest, code } = await readPluginArchive(store.read(bundle), bundle.tag)
  if (!isDeepStrictEqual(manifest, bundle.manifest) || manifest.id !== bundle.source.pluginId) {
    throw new Error('Stored plugin manifest changed')
  }
  return { source: bundle.source, name: manifest.name, code, ...(manifest.grants && { projects: true, connector: manifest.connector }) }
}

export async function recoverInstallations(store: PluginStore): Promise<void> {
  for (const row of store.list()) {
    const active = await verifyStored(store, row.active).then(() => true, () => false)
    const previous = row.previous && samePluginSource(row.active.source, row.previous.source) &&
      await verifyStored(store, row.previous).then(() => true, () => false) ? row.previous : null
    if (active) {
      if (row.previous !== previous) store.save({ ...row, previous })
    } else if (previous) {
      store.save(rollbackRelease(row, previous))
    } else {
      store.remove(pluginKey(row.active.source), true)
    }
  }
  store.collect()
}

export function withRelease(prior: PluginInstallation | undefined, active: VerifiedBundle): PluginInstallation {
  const enabled = prior?.enabled ?? true
  return {
    ...releaseApproval(prior, active),
    active, previous: prior?.working ? prior.active : prior?.previous ?? null, enabled, working: enabled,
  }
}

export function rollbackRelease(row: PluginInstallation, active: VerifiedBundle): PluginInstallation {
  return { ...row, ...releaseApproval(row, active), active, previous: null, working: true }
}

function releaseApproval(prior: PluginInstallation | undefined, active: VerifiedBundle): Pick<PluginInstallation, 'approval'> {
  if (prior && prior.approval?.kind !== 'revoked' && (!isDeepStrictEqual(prior.active.manifest.grants, active.manifest.grants) ||
      !isDeepStrictEqual(prior.active.manifest.connector, active.manifest.connector))) {
    return { approval: { kind: 'required', reason: 'grants-changed' } }
  }
  return prior?.approval ? { approval: prior.approval } : {}
}
