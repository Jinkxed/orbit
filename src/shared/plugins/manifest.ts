import { satisfies, valid, validRange } from 'semver'
import { isRecord } from '../guards'

export const ORBIT_PLUGIN_API_VERSION = '1.0.0'

const ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const VIEW = /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.js$/
const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const DISPLAY_CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/

export type PluginSource = { repositoryId: string; ownerId: string; pluginId: string }
export type PluginTheme = Readonly<Record<string, string>>
export type PluginViewEntry =
  | { kind: 'tab'; theme: PluginTheme }
  | { kind: 'action'; theme: PluginTheme; token: string }

export interface PluginApi {
  views: { onOpen(receive: (entry: PluginViewEntry) => void): () => void }
}

type Contribution = { id: string; label: string }
export type PluginManifest = {
  id: string
  name: string
  version: string
  orbitApi: string
  view: string
  contributes: { tabs: [Contribution]; 'home.sessionActions': [Contribution] }
}

function requireFields(value: unknown, keys: string[], field: string): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) {
    throw new Error(`Invalid plugin ${field} fields`)
  }
  return value
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 64 || value.trim() !== value || !ID.test(value)) {
    throw new Error(`Invalid plugin ${field} ID`)
  }
  return value
}

function requireLabel(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 80 || !value || value.trim() !== value || DISPLAY_CONTROL.test(value)) {
    throw new Error(`Invalid plugin ${field} label`)
  }
  return value
}

function requireContribution(value: unknown, field: string): Contribution {
  if (!Array.isArray(value) || value.length !== 1) throw new Error(`Expected one plugin ${field}`)
  const entry = requireFields(value[0], ['id', 'label'], field)
  return { id: requireId(entry.id, field), label: requireLabel(entry.label, field) }
}

export function parseManifest(input: unknown, apiVersion: string): PluginManifest {
  const manifest = requireFields(input, ['id', 'name', 'version', 'orbitApi', 'view', 'contributes'], 'manifest')
  const { version, orbitApi, view } = manifest
  if (typeof version !== 'string' || !STABLE_VERSION.test(version) || valid(version) !== version) {
    throw new Error('Expected a stable plugin version')
  }
  if (typeof orbitApi !== 'string' || orbitApi.length > 128 || !orbitApi.trim() ||
      !STABLE_VERSION.test(apiVersion) || !validRange(orbitApi) || !satisfies(apiVersion, orbitApi)) {
    throw new Error('Unsupported Orbit plugin API range')
  }
  if (typeof view !== 'string' || view.length > 160 || !VIEW.test(view) || view.trim() !== view) {
    throw new Error('Invalid local plugin view path')
  }

  const contributes = requireFields(manifest.contributes, ['tabs', 'home.sessionActions'], 'contribution')
  const tab = requireContribution(contributes.tabs, 'tab')
  const action = requireContribution(contributes['home.sessionActions'], 'Home action')
  if (tab.id === action.id) throw new Error('Duplicate plugin contribution ID')

  return {
    id: requireId(manifest.id, 'manifest'),
    name: requireLabel(manifest.name, 'name'),
    version,
    orbitApi,
    view,
    contributes: { tabs: [tab], 'home.sessionActions': [action] }
  }
}
