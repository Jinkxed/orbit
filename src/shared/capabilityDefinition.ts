export type CapabilityDestination =
  | 'plan' | 'agents' | 'tasks' | 'sites' | 'shift-queue' | 'session-terminal'
  | 'general' | 'behavior' | 'mobile' | 'appearance' | 'voice' | 'providers' | 'approvals' | 'tracker'
  | 'delegation' | 'for-you' | 'shifts' | 'plugins' | 'experimental' | 'export' | 'releases'
type Owner = 'Orbit' | 'Orbit tool' | 'Orbit plugin' | 'Provider' | 'Local skill'
export type Approval = 'none' | 'scope' | 'review'

export interface Capability {
  readonly id: string
  readonly owner: Owner
  readonly title: string
  readonly purpose: string
  readonly synonyms: string
  readonly destination: CapabilityDestination
  readonly requirements: string
  readonly limitation: string
  readonly approval: Approval
  readonly related: readonly string[]
  readonly revision: number
}

export function feature<const I extends string>(
  id: I, owner: Owner, title: string, synonyms: string, destination: CapabilityDestination,
  purpose: string, requirements: string, limitation: string, approval: Approval, related: string[], revision = 1,
) {
  return { id, owner, title, synonyms, destination, purpose, requirements, limitation, approval, related, revision } as const satisfies Capability
}
