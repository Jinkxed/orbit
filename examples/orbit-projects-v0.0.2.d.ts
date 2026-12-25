// Experimental Orbit plugin API 0.0.2 for views with the three Projects grants.
// Replies cross a process boundary. Validate them before using these shapes.
export type Identity = { workspaceId: string; userId: string; workspaceSlug: string | null }
export type Snapshot = {
  identity: Identity
  revision: number
  families: Array<{
    root: string
    openTarget: string
    openLabel?: string
    waitingLabel?: string | undefined
    stepLine?: string | undefined
    members: Array<{ ref: string; title: string; provider: string }>
  }>
}
export type CardChanges = { reset: Snapshot } | {
  identity: Identity
  revision: number
  changed: Snapshot['families']
  /** Replace the root order, dropping omitted roots. Orbit decodes compact transport edits before this reply. */
  order?: string[]
}
export type Destination =
  | { primary: string; directProjectId: null }
  | { primary: null; directProjectId: string }
export type LinkEntry = (Destination | { primary: null; directProjectId: null }) & {
  related: string[]
  source: 'manual' | 'title' | 'branch' | 'worktree' | 'launch' | 'message'
  order: number
  revision: number
}
export type SavedRecords = {
  revision: number
  book: { entries: Record<string, LinkEntry> }
  preferences?: unknown
  anchor?: unknown
}
export type ConnectionProvider = 'codex' | 'claude'
export type ConnectionChange = 'changed' | 'unchanged' | 'unavailable'
export type Connection = SavedRecords & {
  /** Only the selected provider is disclosed. */
  provider: ConnectionProvider
  identity: Identity
  sessions: Snapshot
  sessionRef?: string | undefined
  returnKey?: string | undefined
  /** Opaque strings for this verified tab's connection, when view.cache is advertised. */
  viewCache?: Record<string, string>
  capabilities: string[]
}
export type SessionLabel = {
  ref: string
  text: string
  reference?: { key: string; url: string; status?: string | undefined; collapseLeadingKey?: boolean }
}
export type ConnectorRequest = { operation: string; args: Record<string, unknown> }
export type Proposal = Destination & { title: string; context: string }
export type ProjectCall =
  /** Requires connections.change and a user gesture. Orbit owns the picker and replaces the view on change. */
  | [method: 'changeConnection']
  /** Requires view.cache. Upsert an opaque string, or delete its key with null. */
  | [method: 'cache', input: { key: string; value: string | null }]
  /** Requires sessions.changes. One pending wake per view. No card data in the wake. */
  | [method: 'waitCards']
  /** Requires sessions.changes. Returns CardChanges against the last delivered revision. */
  | [method: 'cardChanges', input: { revision: number }]
  | [method: 'connect' | 'snapshot' | 'beginContext' | 'close']
  | [method: 'read' | 'contextRead', input: ConnectorRequest]
  | [method: 'save', input: SavedRecords]
  | [method: 'labels', input: { labels: readonly SessionLabel[] }]
  | [method: 'open', input: { ref: string; returnKey?: string | undefined }]
  | [method: 'external', input: { url: string }]
  | [method: 'compose', input: Proposal]
export type ProjectMethod = ProjectCall[0]
export interface ProjectsApi {
  call(...args: ProjectCall): Promise<unknown>
}
export type ViewEntry = { theme: Readonly<Record<string, string>> } & (
  | { kind: 'tab' }
  | { kind: 'action'; token: string }
)
declare global {
  interface Window {
    readonly orbitPlugin: {
      views: { onOpen(receive: (entry: ViewEntry) => void): () => void }
      projects: ProjectsApi
      extensions: { setLabels(labels: readonly SessionLabel[]): Promise<void> }
    }
  }
}
