import { isRecord, isStrings } from '../../shared/guards'

export type AgentGroup = { id: string; label: string; members: string[] }
export const storageKey = 'orbit.agents.groups.v1'

export function loadAgentGroups(): AgentGroup[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    if (Array.isArray(saved)) return saved.filter((g): g is AgentGroup =>
      isRecord(g) && typeof g.id === 'string' && typeof g.label === 'string' && isStrings(g.members))
  } catch { /* A storage failure is reported when a change is attempted. */ }
  return []
}
