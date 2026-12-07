import type { CliServer, CliSession } from '../../../../src/main/sites/mcp/types'
import { structuredResult, ToolCallError } from '../../../../src/main/sites/mcp/types'
import { siteStore, type StoreOptions } from '../../../fixtures/siteMcp/sites.mjs'

export type Store = ReturnType<typeof siteStore>

/** A stand-in store's tools as a CLI reports them. */
export const cliTools = (stores: Store[]): CliServer['tools'] =>
  stores.flatMap((store) => store.tools.map((t) => ({ name: t.name, title: t.title ?? null, destructive: t.annotations?.destructiveHint ?? null })))

/** A call into stand-in stores (the one that has the tool), read as the CLI clients read it: tool errors thrown. */
export function callStore(...stores: Store[]) {
  return async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const store = stores.find((s) => s.tools.some((t) => t.name === tool)) ?? stores[0]!
    return structuredResult(store.call(tool, args), tool)
  }
}

export interface StandInServer {
  name: string
  status?: CliServer['status']
  connector?: boolean
  serverName?: string
  /** The collections it offers, one store each (default: one bare collection). */
  stores?: StoreOptions[]
}

/** A CLI session over stand-in stores: what OpenCli would start. Counts its opens and closes in `stats`. */
export function standInCli(servers: StandInServer[], opts: { cannotCall?: string; partial?: string } = {}) {
  const stores = new Map(servers.map((s) => [s.name, (s.stores ?? [{}]).map((o) => siteStore(o))]))
  const stats = { opened: 0, closed: 0 }
  const state = new Map(servers.map((s) => [s.name, { ...s }]))
  const session = (): CliSession => ({
    cannotCall: opts.cannotCall ?? null,
    async servers(only) {
      const list = [...state.values()]
        .filter((s) => only === undefined || s.name === only)
        .map((s): CliServer => {
          const status = s.status ?? 'connected'
          return {
            name: s.name,
            status,
            connector: s.connector ?? false,
            serverName: s.serverName ?? null,
            tools: status === 'connected' ? cliTools(stores.get(s.name)!) : [],
          }
        })
      return { list, partial: opts.partial ?? null }
    },
    call: (server, tool, args) => {
      const s = state.get(server)
      if (!s || (s.status ?? 'connected') !== 'connected') return Promise.reject(new ToolCallError(`MCP server not connected: ${server}`))
      return callStore(...stores.get(server)!)(tool, args)
    },
    async close() {
      stats.closed++
    },
  })
  return {
    /** Each server's stores, by server name. */
    stores,
    stats,
    /** Changes a server between reads (a sign-in that expired, say). */
    set(name: string, change: Partial<StandInServer>) {
      Object.assign(state.get(name)!, change)
      if (change.stores) stores.set(name, change.stores.map((o) => siteStore(o)))
    },
    open: async (): Promise<CliSession> => {
      stats.opened++
      return session()
    },
  }
}
