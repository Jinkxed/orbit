import { describe, expect, it } from 'vitest'
import sample from '../../../examples/session-shortcut/manifest.json'
import { ORBIT_PLUGIN_API_VERSION, parseManifest } from '../../../src/shared/plugins/manifest'

const parse = (input: unknown) => parseManifest(input, ORBIT_PLUGIN_API_VERSION)

describe('plugin manifests', () => {
  it('accepts the standalone example and returns independent values', () => {
    const result = parse(sample)
    expect(result).toEqual(sample)
    expect(result.contributes.tabs[0]).not.toBe(sample.contributes.tabs[0])
  })

  it('accepts a compatible range and a nested local view', () => {
    const manifest = { ...sample, orbitApi: '>=0.0.1 <0.1.0', view: 'assets/views/main.js' }
    expect(parse(manifest)).toEqual(manifest)
  })

  it.each([
    ['non-object', null],
    ['unknown grant', { ...sample, grants: ['session.read'] }],
    ['missing view', { ...sample, view: undefined }],
    ['invalid source ID', { ...sample, id: 'Session Shortcut' }],
    ['control in display name', { ...sample, name: 'Session\u202eshortcut' }],
    ['unreleased stable API', { ...sample, orbitApi: '^1.0.0' }],
    ['incompatible range', { ...sample, orbitApi: '^2.0.0' }],
    ['invalid range', { ...sample, orbitApi: 'version one' }],
    ['blank range', { ...sample, orbitApi: ' ' }],
    ['prerelease version', { ...sample, version: '1.0.0-beta.1' }],
    ['noncanonical version', { ...sample, version: '01.0.0' }],
    ['absolute path', { ...sample, view: '/view.js' }],
    ['parent path', { ...sample, view: 'other/../view.js' }],
    ['query string', { ...sample, view: 'view.js?url' }],
    ['extra contribution', { ...sample, contributes: { ...sample.contributes, worker: {} } }],
    ['missing tab', { ...sample, contributes: { ...sample.contributes, tabs: [] } }],
    ['second action', {
      ...sample,
      contributes: { ...sample.contributes, 'home.sessionActions': [{ id: 'open', label: 'Open' }, { id: 'close', label: 'Close' }] }
    }],
    ['duplicate ID', { ...sample, contributes: { ...sample.contributes, tabs: [{ id: 'open', label: 'Open' }] } }],
    ['undeclared entry point', {
      ...sample,
      contributes: { ...sample.contributes, tabs: [{ ...sample.contributes.tabs[0], view: 'different.js' }] }
    }]
  ])('rejects %s', (_label, manifest) => {
    expect(() => parse(manifest)).toThrow()
  })
})
