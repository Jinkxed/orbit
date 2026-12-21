import { isRecord } from './guards'
import type { WindowFamilyKey } from './settingKeys'

export const DELEGATION_KEY = 'delegation'
export const delegationRunKey = (id: string): WindowFamilyKey => `delegation.run.${id}`
export const STRATEGIES = ['off', 'conservative', 'balanced', 'economy'] as const
export type DelegationStrategy = (typeof STRATEGIES)[number]
export const isDelegationStrategy = (value: unknown): value is DelegationStrategy => STRATEGIES.some((s) => s === value)
export const WORKER_ROLES = ['execute', 'review'] as const
export const DELEGATION_ROLES = ['lead', ...WORKER_ROLES] as const
export type DelegationRole = (typeof DELEGATION_ROLES)[number]

/** How much one request may hand to automatic workers. */
export interface DelegationLimits {
  /** Workers started for one request, in all. */
  total: number
  /** Workers running at once. */
  concurrent: number
  /** Follow-ups (corrections, redirects) the lead may send each worker. */
  followUps: number
}

export const DEFAULT_LIMITS: DelegationLimits = { total: 10, concurrent: 5, followUps: 3 }
/** The most each limit may be set to: a card runs eight side sessions at once (MAX_LIVE_SIDE_SESSIONS). */
export const LIMIT_MAX: DelegationLimits = { total: 20, concurrent: 8, followUps: 10 }
/** The least each limit may be set to. */
export const LIMIT_MIN: DelegationLimits = { total: 1, concurrent: 1, followUps: 0 }

export interface DelegationSettings {
  strategy: DelegationStrategy
  crossProvider: boolean
  /** Exact picker keys. Discovery must never opt a new model or route into delegation. */
  roles: Record<string, DelegationRole[]>
  limits: DelegationLimits
}

/** Each saved limit that is a whole number in range; the default for any other. */
function parseLimits(saved: unknown): DelegationLimits {
  const limits = { ...DEFAULT_LIMITS }
  if (!isRecord(saved)) return limits
  for (const key of Object.keys(limits) as (keyof DelegationLimits)[]) {
    const value = saved[key]
    if (Number.isSafeInteger(value) && (value as number) >= LIMIT_MIN[key] && (value as number) <= LIMIT_MAX[key]) limits[key] = value as number
  }
  return limits
}

export function parseDelegation(raw: string | null): DelegationSettings {
  if (raw === null) return {
    strategy: 'off',
    crossProvider: true,
    roles: {
      'claude-opus-5-5': ['lead', 'execute', 'review'],
      'claude-sonnet-5-5': ['execute'],
      'gpt-6.3-astra': ['lead', 'execute', 'review'],
      'gpt-6.2-astra': ['lead', 'execute', 'review'],
      'gpt-6.2-sol': ['execute'],
    },
    limits: { ...DEFAULT_LIMITS },
  }
  let saved: unknown
  try {
    saved = JSON.parse(raw)
  } catch {
    saved = null
  }
  if (!isRecord(saved) || !isDelegationStrategy(saved.strategy) || typeof saved.crossProvider !== 'boolean' || !isRecord(saved.roles)) {
    return { strategy: 'off', crossProvider: false, roles: {}, limits: { ...DEFAULT_LIMITS } }
  }
  const roles = Object.fromEntries(Object.entries(saved.roles).flatMap(([key, list]) =>
    Array.isArray(list) ? [[key, list.filter((r): r is DelegationRole => DELEGATION_ROLES.some((role) => role === r))]] : [],
  ))
  return { strategy: saved.strategy, crossProvider: saved.crossProvider, roles, limits: parseLimits(saved.limits) }
}

export function delegationRoles(settings: DelegationSettings, key: string): DelegationRole[] {
  return Object.hasOwn(settings.roles, key) ? settings.roles[key]! : []
}
