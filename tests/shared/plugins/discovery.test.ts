import { describe, expect, it } from 'vitest'
import sample from '../../../examples/session-shortcut/manifest.json'
import { officialPlugins } from '../../../src/shared/plugins/catalog'
import { pluginDiscoveryState, rankPluginPurposes } from '../../../src/shared/plugins/discovery'
import type { InstalledPlugin } from '../../../src/shared/plugins/install'
import { ORBIT_PLUGIN_API_VERSION, parseManifest, PROJECT_GRANTS } from '../../../src/shared/plugins/manifest'
import { connector } from '../../main/plugins/sampleConnector'

const linear = officialPlugins[0]
const base: InstalledPlugin = {
  source: { repositoryId: '12', ownerId: '34', pluginId: sample.id },
  repository: 'sample/shortcut',
  publisher: 'sample',
  url: 'https://github.com/sample/shortcut/releases/tag/v1.0.0',
  enabled: true,
  rollbackVersion: null,
  hasSavedConnectorData: false,
  manifest: parseManifest(sample, ORBIT_PLUGIN_API_VERSION),
}
const connectedPlugin: InstalledPlugin = {
  ...base,
  source: linear.source,
  trust: { status: 'local', changes: [] },
  manifest: parseManifest({ ...sample, id: linear.source.pluginId, grants: PROJECT_GRANTS, connector }, ORBIT_PLUGIN_API_VERSION),
}

describe('plugin discovery state', () => {
  it('uses the installed release and its current approval status', () => {
    expect(pluginDiscoveryState()).toBe('available')
    expect(pluginDiscoveryState(base)).toBe('installed')
    expect(pluginDiscoveryState({ ...base, enabled: false })).toBe('disabled')
    expect(pluginDiscoveryState({ ...base, enabled: false, manifest: { ...base.manifest, orbitApi: '^1.0.0' } })).toBe('incompatible')
    expect(pluginDiscoveryState(connectedPlugin)).toBe('enabled')
    expect(pluginDiscoveryState({ ...connectedPlugin, trust: { status: 'signed', changes: [] } })).toBe('enabled')
    expect(pluginDiscoveryState({ ...connectedPlugin, trust: undefined })).toBe('setup')
    expect(pluginDiscoveryState({ ...connectedPlugin, trust: { status: 'required', changes: ['Approval could not be verified.'] } })).toBe('setup')
    expect(pluginDiscoveryState({ ...connectedPlugin, manifest: { ...connectedPlugin.manifest, orbitApi: '^1.0.0' },
      trust: { status: 'revoked', changes: [] } })).toBe('revoked')
    expect(pluginDiscoveryState({ ...connectedPlugin, enabled: false, trust: { status: 'revoked', changes: [] } })).toBe('revoked')
    expect(pluginDiscoveryState({ ...connectedPlugin, trust: { status: 'revoked', changes: [] } })).toBe('revoked')
  })
})

describe('plugin purpose discovery', () => {
  it.each([
    ['Open the LINEAR tab', 'tab'],
    ['Link sessions to Linear issues', 'session-links'],
    ['Review issue context before sending', 'reviewed-context'],
  ])('matches %s with no plugins installed', (query, kind) => {
    expect(rankPluginPurposes(query)[0]).toMatchObject({ kind, source: linear.source, official: true, state: 'available' })
    expect(rankPluginPurposes('nonlinear')).toEqual([])
    expect(rankPluginPurposes('?!')).toEqual([])
  })

  it('ranks active matches first and uses relevance within that group', () => {
    expect(rankPluginPurposes('Linear tab', [base])[0]).toMatchObject({ kind: 'tab', source: base.source, state: 'installed' })
    expect(rankPluginPurposes('Linear tab', [base, connectedPlugin])[0]).toMatchObject({
      kind: 'tab', source: linear.source, state: 'enabled',
    })
    expect(rankPluginPurposes('Linear tab', [base, { ...connectedPlugin, enabled: false }])[0]?.source).toEqual(base.source)
    expect(rankPluginPurposes('Link a session to an issue', [base])[0]).toMatchObject({
      kind: 'session-links', source: linear.source, state: 'available',
    })
    expect(rankPluginPurposes('Home action', [base])[0]).toMatchObject({
      kind: 'session-action', source: base.source, label: 'Home session action', official: false,
    })
  })

  it('ignores private releases and guest text even in validated public manifests', () => {
    const spoof: InstalledPlugin = {
      ...connectedPlugin,
      source: { ...linear.source, ownerId: '123' },
      publisher: 'Linear',
      details: { summary: 'octopus', description: 'octopus' },
      manifest: parseManifest({
        ...connectedPlugin.manifest,
        name: linear.name,
        contributes: {
          tabs: [{ id: 'octopus', label: 'Linear octopus' }],
          'home.sessionActions': [{ id: 'context', label: 'Reviewed Linear context' }],
        },
      }, ORBIT_PLUGIN_API_VERSION),
    }
    const privateInstall = { ...connectedPlugin, privateRelease: true }
    const installations = [spoof, privateInstall]
    expect(rankPluginPurposes('octopus', installations)).toEqual([])
    expect(rankPluginPurposes('Linear', installations)).toEqual(rankPluginPurposes('Linear'))
    expect(rankPluginPurposes('Linear', installations).every(match => match.official && match.state === 'available')).toBe(true)
    expect(rankPluginPurposes('plugin tab', installations)).toContainEqual(expect.objectContaining({
      source: spoof.source, kind: 'tab', label: 'Plugin tab', official: false,
    }))
  })
})
