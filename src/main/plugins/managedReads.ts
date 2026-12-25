import { isRecord, isUuid } from '../../shared/guards'
import type { ConnectorProfile, ManagedRead } from '../../shared/plugins/connector'
import { AccessError, createConnector, type Row, type VerifiedSession } from './connector'
import { ReadDenied } from './profiles'
import { openManagedClaude } from './claudeSession'

type Client = Awaited<ReturnType<typeof openManagedClaude>>

function at(input: unknown, path: string): unknown {
  let value = input
  for (const key of path.split('.')) {
    if (Array.isArray(value) && value.length === 1) value = value[0]
    if (value === null) return null
    if (!isRecord(value) || !Object.hasOwn(value, key)) return undefined
    value = value[key]
  }
  return value
}

function fill(value: unknown, args: Row, self: string): unknown {
  if (Array.isArray(value)) return value.map(item => fill(item, args, self))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, args, self)]))
  if (typeof value !== 'string' || !value.startsWith('$')) return value
  return value === '$self' ? self : args[value.slice(1)]
}

// The adapter maps only the provider envelope. The ordinary projection, self-only
// membership checks, selector tracking and one-use continuation rules still apply.
function normalize(data: unknown, read: ManagedRead, rows: string | undefined, skip: number, limit: number) {
  const items = at(data, read.rows)
  if (!isRecord(data) || !Array.isArray(items) || !items.every(isRecord)) throw new Error('Invalid provider page')
  const mapped = (item: Row) => {
    const result = { ...item }
    for (const [key, path] of Object.entries(read.map ?? {})) result[key] = at(item, path)
    return result
  }
  if (!rows) {
    if (!items.length) throw new AccessError('denied', 'Missing item', true)
    if (items.length !== 1) throw new Error('Ambiguous provider response')
    return mapped(items[0])
  }
  let more = false
  if (read.pageSize) {
    const { page, totalCount } = data
    if (!isRecord(page) || page.offset !== skip || page.count !== items.length || items.length > read.pageSize) {
      throw new Error('Incomplete provider page')
    }
    const end = skip + items.length
    if (totalCount === undefined && typeof page.hasMore === 'boolean') more = page.hasMore
    else if (typeof totalCount === 'number' && Number.isSafeInteger(totalCount) && totalCount >= end) {
      more = end < totalCount
      if (page.hasMore !== undefined && page.hasMore !== more) throw new Error('Conflicting provider page')
    } else throw new Error('Missing provider page boundary')
    if (more && !items.length) throw new Error('Empty continuation')
  }
  const visible = read.excludeArchived ? items.filter(item => {
    if (item.archivedAt !== null && typeof item.archivedAt !== 'string') throw new Error('Unknown archival state')
    return item.archivedAt === null
  }) : items
  // Embedded arrays have no server-side ordering. Order the whole set before taking a page.
  const field = read.newestFirst
  const ordered = field ? visible.map(item => {
    const value = item[field]
    const time = typeof value === 'string' ? Date.parse(value) : NaN
    return { item, time: Number.isFinite(time) ? time : -Infinity }
  }).sort((a, b) => b.time - a.time).map(row => row.item) : visible
  const end = skip + (read.pageSize ? items.length : limit)
  const page = read.pageSize ? ordered : ordered.slice(skip, end)
  if (!read.pageSize) more = end < visible.length
  return { [rows]: page.map(mapped), hasNextPage: more, ...(more && { cursor: String(end) }) }
}

export function managedReads(client: Client, config: ConnectorProfile, signal: AbortSignal): VerifiedSession {
  const provider = config.claude!
  let self = ''
  async function invoke(tool: string, args: Row) {
    signal.throwIfAborted()
    const answer = await client.call(tool, args)
    signal.throwIfAborted()
    return answer
  }
  return {
    verify: () => client.verify(),
    async identity() {
      const result = await invoke(provider.tool, provider.args)
      const workspace = at(result, provider.workspace)
      const user = at(result, provider.user)
      if (!isRecord(workspace) || !isRecord(user) || !isUuid(user.id) || (self && self !== user.id)) throw new ReadDenied()
      self = user.id
      return [workspace, user]
    },
    async call(name, args, index) {
      const op = config.operations.find(o => config.name + '.' + o.name === name)
      const read = index !== undefined && op?.variants[index]?.claude
      if (!op || !read || !self) throw new ReadDenied()
      const input = fill(read.args, args, self) as Row
      const skip = Number(args.cursor ?? 0)
      if (!Number.isSafeInteger(skip) || skip < 0) throw new ReadDenied()
      if (read.pageSize) Object.assign(input, { skip, limit: read.pageSize })
      const data = await invoke(read.tool, input)
      return normalize(data, read, op.rows, skip, typeof args.limit === 'number' ? args.limit : 250)
    },
  }
}

export function managedTools(config: ConnectorProfile) {
  const tools = new Set([config.claude!.tool])
  for (const op of config.operations) for (const variant of op.variants) {
    if (variant.claude) tools.add(variant.claude.tool)
  }
  return tools
}

export function claudeConnector(binary: () => Promise<string | null>, waitForView: (signal: AbortSignal) => Promise<void>): typeof createConnector {
  return (_, signal, config, check) => createConnector(binary, signal, config, check, async stop => {
    const provider = config.claude
    if (!provider) throw new AccessError('unavailable', 'unavailable')
    const bin = await binary()
    check?.()
    if (!bin) throw new AccessError('unavailable', 'unavailable')
    const tools = managedTools(config)
    const client = await openManagedClaude(bin, stop, provider.endpoint, [...tools], () => waitForView(stop)).catch(error => {
      if (error instanceof Error && error.message === 'unavailable') throw new AccessError('unavailable', 'unavailable')
      throw new ReadDenied()
    })
    return managedReads(client, config, stop)
  })
}
