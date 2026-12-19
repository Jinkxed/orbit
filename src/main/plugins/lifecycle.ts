import { isDeepStrictEqual } from 'node:util'
import type { InstalledPlugin, PluginReleaseInfo } from '../../shared/plugins/install'
import { samePluginSource } from '../../shared/plugins/install'
import { type PluginInstallation, type PluginStore, type VerifiedBundle } from '../store/plugins'
import { readPluginArchive } from './archive'

export function releaseInfo({ source, repository, publisher, url, manifest }: VerifiedBundle): PluginReleaseInfo {
  return { source, repository, publisher, url, manifest }
}

export function listInstallations(store: PluginStore): InstalledPlugin[] {
  return store.list().map(({ active, enabled, previous }) => ({
    ...releaseInfo(active), enabled, rollbackVersion: previous?.manifest.version ?? null,
  }))
}

export async function verifyStored(store: PluginStore, bundle: VerifiedBundle) {
  const { manifest, code } = await readPluginArchive(store.read(bundle), bundle.tag)
  if (!isDeepStrictEqual(manifest, bundle.manifest) || manifest.id !== bundle.source.pluginId) {
    throw new Error('Stored plugin manifest changed')
  }
  return { source: bundle.source, name: manifest.name, code }
}

export async function recoverInstallations(store: PluginStore): Promise<void> {
  for (const row of store.list()) {
    const active = await verifyStored(store, row.active).then(() => true, () => false)
    const previous = row.previous && samePluginSource(row.active.source, row.previous.source) &&
      await verifyStored(store, row.previous).then(() => true, () => false) ? row.previous : null
    if (active) {
      if (row.previous !== previous) store.save({ ...row, previous })
    } else if (previous) {
      store.save({ ...row, active: previous, previous: null, working: true })
    } else {
      store.remove(row.active.source.pluginId)
    }
  }
  store.collect()
}

export function withRelease(prior: PluginInstallation | undefined, active: VerifiedBundle): PluginInstallation {
  const enabled = prior?.enabled ?? true
  return { active, previous: prior?.working ? prior.active : prior?.previous ?? null, enabled, working: enabled }
}
