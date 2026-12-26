import type { CapabilityDestination } from '../../shared/capabilities'
import type { SettingsSection } from '../settings/SettingsPage'
import { AGENTS, FOR_YOU, PLAN, SHIFTS, SITES, type View } from '../views'

type FeatureTarget =
  | { kind: 'view'; view: View; label: string; setup?: SettingsSection }
  | { kind: 'terminal'; label: string; setup?: never }
  | { kind: 'settings'; label: string; setup: SettingsSection }

/** Search navigates. The provider finder offers setup even when the primary destination is a view. */
export function featureTarget(destination: CapabilityDestination): FeatureTarget {
  switch (destination) {
    case 'agents': return { kind: 'view', view: AGENTS, label: 'Agents' }
    case 'plan': return { kind: 'view', view: PLAN, label: 'Plan' }
    case 'tasks': return { kind: 'view', view: FOR_YOU, label: 'Tasks', setup: 'for-you' }
    case 'sites': return { kind: 'view', view: SITES, label: 'Sites' }
    case 'shift-queue': return { kind: 'view', view: SHIFTS, label: 'Shifts', setup: 'shifts' }
    case 'session-terminal': return { kind: 'terminal', label: 'Session' }
    default: return { kind: 'settings', setup: destination, label: 'Settings' }
  }
}

export const setupLabels: Record<SettingsSection, string> = {
  appearance: 'Appearance settings',
  behavior: 'How Orbit works',
  approvals: 'Approval settings',
  delegation: 'Delegation settings',
  experimental: 'Experimental settings',
  export: 'Export settings',
  'for-you': 'Task settings',
  general: 'General settings',
  mobile: 'Mobile settings',
  plugins: 'Plugin settings',
  providers: 'Provider setup',
  releases: 'Release notes',
  shifts: 'Shifts & schedule',
  tracker: 'Tracker permissions',
  voice: 'Voice settings',
}
