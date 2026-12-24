import { samePluginSource } from './install'
import type { PluginSource } from './manifest'

// Only these exact GitHub identities get an Official label. They receive no additional permissions.
export const linearPlugin = {
  source: { repositoryId: '1503566776', ownerId: '83720831', pluginId: 'linear-for-orbit' },
  name: 'Linear for Orbit',
  summary: 'Link sessions to issues and start work from the Linear tab.',
  description: 'Pin Linear projects and see which sessions are working or waiting for you under each issue. Link a session from Home or review issue context before starting a new session.',
  purposes: [
    {
      kind: 'tab',
      label: 'Linear tab',
      summary: 'Open pinned Linear projects and see sessions grouped by issue.',
      keywords: 'linear plugin tab tabs pinned project projects board',
    },
    {
      kind: 'session-links',
      label: 'Linear session links',
      summary: 'Link a session to a Linear issue from Home.',
      keywords: 'linear link links linked linking attach session sessions issue issues ticket tickets home',
    },
    {
      kind: 'reviewed-context',
      label: 'Reviewed Linear context',
      summary: 'Review issue context before sending a new session.',
      keywords: 'linear review reviewed issue context draft compose start new session',
    },
  ],
} as const

export const officialPlugins = [linearPlugin] as const

export const officialPlugin = (source: PluginSource) => officialPlugins.find(entry => samePluginSource(entry.source, source))

export type PluginDetails = { summary: string; description: string; preview?: string }
export type PluginRelease = { version: string; url: string }
export type PluginCatalog = { releases: Record<string, PluginRelease>; failed: string[]; privateChecks?: string[] }
