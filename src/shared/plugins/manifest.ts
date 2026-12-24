import { parseConnector, type ConnectorProfile } from './connector'
import { satisfies, valid, validRange } from 'semver'
import { isRecord } from '../guards'
import type { SessionLabel } from './projects'

export const ORBIT_PLUGIN_API_VERSION = '0.0.2'
export const PROJECT_GRANTS = ['sessions.cardData', 'sessions.interactive', 'connectors.read:provider-reads'] as const

export function matchPluginGrants(input: unknown) {
  if (Array.isArray(input) && input.length === PROJECT_GRANTS.length &&
      PROJECT_GRANTS.every((grant, index) => input[index] === grant)) return PROJECT_GRANTS
}

export function hasOutdatedPluginGrants(grants: unknown): boolean {
  return grants !== undefined && !matchPluginGrants(grants)
}

const ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const VIEW = /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.js$/
const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const DISPLAY_CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/

// A monorepo publishes one archive per tag. Split at the last separator because IDs can contain "-v".
export function parsePluginTag(tag: string) {
  const separator = tag.lastIndexOf('-v')
  const id = separator < 0 ? undefined : tag.slice(0, separator)
  const version = separator < 0 ? tag.replace(/^v/, '') : tag.slice(separator + 2)
  if (id !== undefined && (id.length > 64 || !ID.test(id))) return null
  if (version.length > 80 || !STABLE_VERSION.test(version) || !valid(version)) return null
  return { id, version }
}

export type PluginSource = { repositoryId: string; ownerId: string; pluginId: string }
export type PluginTheme = Readonly<Record<string, string>>
export type PluginViewEntry =
  | { kind: 'tab'; theme: PluginTheme }
  | { kind: 'action'; theme: PluginTheme; token: string }

export type ProjectMethod = 'connect' | 'changeConnection' | 'read' | 'snapshot' | 'waitCards' | 'cardChanges' | 'save' | 'open' | 'external'
  | 'beginContext' | 'contextRead' | 'labels' | 'compose' | 'close' | 'cache'

export interface PluginApi {
  projects?: { call(method: ProjectMethod, input?: unknown): Promise<unknown> }
  extensions?: { setLabels(labels: readonly SessionLabel[]): Promise<void> }
  views: { onOpen(receive: (entry: PluginViewEntry) => void): () => void }
}

type Contribution = { id: string; label: string }
export type PluginManifest = {
  connector?: ConnectorProfile
  grants?: typeof PROJECT_GRANTS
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
  const granted = isRecord(input) && Object.hasOwn(input, 'grants')
  const manifest = requireFields(input, ['id', 'name', 'version', 'orbitApi', 'view', 'contributes', ...(granted ? ['grants', 'connector'] : [])], 'manifest')
  const grants = granted ? matchPluginGrants(manifest.grants) : undefined
  if (granted && !grants) throw new Error('Unsupported plugin grants')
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
    ...(grants && { grants, connector: parseConnector(manifest.connector) }),
    id: requireId(manifest.id, 'manifest'),
    name: requireLabel(manifest.name, 'name'),
    version,
    orbitApi,
    view,
    contributes: { tabs: [tab], 'home.sessionActions': [action] }
  }
}
