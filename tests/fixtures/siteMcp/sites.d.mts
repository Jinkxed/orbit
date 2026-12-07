export interface StoreSite {
  id: string
  title: string
  name: string | null
  url: string | null
  updatedAt: string
  mine?: boolean
  owner?: string
}

export interface StoreOptions {
  prefix?: string
  sites?: StoreSite[]
  pageSize?: number
  change?: boolean
  breaks?: boolean
  title?: string
  broken?: boolean
  envelope?: boolean
}

export interface StoreTool {
  name: string
  title?: string
  inputSchema: unknown
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
}

export interface StoreResult {
  content: { type: 'text'; text: string }[]
  structuredContent?: unknown
  isError?: boolean
}

export function siteStore(options?: StoreOptions): {
  tools: StoreTool[]
  call(name: string, args?: Record<string, unknown>): StoreResult
  calls: { name: string; args: Record<string, unknown> }[]
  sites: StoreSite[]
}
