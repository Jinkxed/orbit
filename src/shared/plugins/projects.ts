import type { PluginAccess } from './install'
import type { SessionRef } from '../thread'
import type { TicketStateType } from '../tickets'

export type Scope = { workspaceId: string; userId: string }
export const HOME_LABEL_LIFETIME_MS = 5 * 60_000
export type ReferenceTarget = { id: string; key: string; url: string; status?: string }
export type SessionLabel = {
  ref: string
  text: string
  reference?: Omit<ReferenceTarget, 'id'> & { collapseLeadingKey?: boolean }
}
export type VerifiedReference = ReferenceTarget & {
  token: string
  statusType?: TicketStateType | null
  collapseLeadingKey: boolean
}
export type HomeDestination = { cardKey: string; reference?: VerifiedReference; expiresAt?: number; text: string }

export type HomeReference = PluginAccess & { cardKey: string; token: string }
export type ProjectNotice = PluginAccess & (
  | { kind: 'open'; session: SessionRef; retained: string[] }
  | { kind: 'close' }
  | { kind: 'compose'; id: string; target: string; title: string; context: string }
  | { kind: 'labels'; scope: Scope; workspaceSlug: string | null; labels: HomeDestination[]; partial?: string }
  | { kind: 'revoked' }
)
