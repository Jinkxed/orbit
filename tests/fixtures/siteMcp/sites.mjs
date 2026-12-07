// A stand-in site host: the site contract's tools (docs/superpowers/specs/2026-12-07-site-mcps-design.md) over an
// in-memory list, as MCP CallToolResults. Shared by the stdio MCP server (server.mjs), the stand-in claude
// (claude.mjs) and the unit tests.
//
// options:
//   prefix       the collection's prefix ('' for bare names; default '')
//   sites        the sites it starts with (default: three)
//   pageSize     sites per list page (default 2)
//   change       false: list_sites only (default true)
//   breaks       destructiveHint on update_site_name: true, false, or undefined (not set)
//   title        list_sites' title (MCP Tool.title), when set
//   broken       list_sites answers something that is not a site list
//   envelope     every result wrapped as { data: <result> } (Section's mcp-core shape)

const base = 'example.test'

const SITES = [
  { id: 's1', title: 'Q3 plan', name: 'q3-plan', url: `https://q3-plan.${base}/`, updatedAt: '2026-12-01T10:00:00.000Z', mine: true },
  { id: 's2', title: 'Launch notes', name: 'launch', url: `https://launch.${base}/`, updatedAt: '2026-12-05T10:00:00.000Z', mine: false, owner: 'Dana' },
  { id: 's3', title: 'Draft', name: null, url: null, updatedAt: '2026-12-03T10:00:00.000Z', mine: true },
]

export function siteStore(options = {}) {
  const prefix = options.prefix ? `${options.prefix}_` : ''
  const sites = structuredClone(options.sites ?? SITES)
  const pageSize = options.pageSize ?? 2
  const change = options.change !== false
  const calls = []
  let clock = Date.parse('2026-12-07T00:00:00.000Z')
  const tick = () => new Date((clock += 60_000)).toISOString()

  const tools = [
    {
      name: `${prefix}list_sites`,
      ...(options.title ? { title: options.title } : {}),
      inputSchema: { type: 'object', properties: { offset: { type: 'number' }, limit: { type: 'number' } } },
      annotations: { readOnlyHint: true },
    },
    ...(change
      ? [
          {
            name: `${prefix}update_site_title`,
            inputSchema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } }, required: ['id', 'title'] },
            annotations: { readOnlyHint: false, destructiveHint: false },
          },
          {
            name: `${prefix}update_site_name`,
            inputSchema: {
              type: 'object',
              properties: { id: { type: 'string' }, name: { type: 'string' }, confirmOldLinkBreaks: { type: 'boolean' } },
              required: ['id', 'name'],
            },
            annotations: { readOnlyHint: false, ...(options.breaks === undefined ? {} : { destructiveHint: options.breaks }) },
          },
        ]
      : []),
  ]

  const refuse = (text) => ({ content: [{ type: 'text', text }], isError: true })
  const ok = (result) => {
    // A copy: what a server sends is its state at that moment, not a live view of it.
    const structuredContent = structuredClone(options.envelope ? { data: result, guidance: 'stand-in' } : result)
    return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent }
  }
  const find = (id) => sites.find((s) => s.id === id)

  function call(name, args = {}) {
    calls.push({ name, args })
    if (name === `${prefix}list_sites`) {
      if (options.broken) return ok({ items: [] })
      const offset = typeof args.offset === 'number' ? args.offset : 0
      return ok({ sites: sites.slice(offset, offset + pageSize), total: sites.length })
    }
    if (change && name === `${prefix}update_site_title`) {
      const site = find(args.id)
      if (!site) return refuse('No site has that id.')
      if (args.title === 'taken') return refuse('That title is not allowed here.')
      Object.assign(site, { title: args.title, updatedAt: tick() })
      return ok({ site })
    }
    if (change && name === `${prefix}update_site_name`) {
      const site = find(args.id)
      if (!site) return refuse('No site has that id.')
      if (options.breaks !== false && args.confirmOldLinkBreaks !== true) return refuse('Changing the address breaks the old link. Send confirmOldLinkBreaks: true.')
      if (sites.some((s) => s.name === args.name)) return refuse(`The address ${args.name} is taken.`)
      Object.assign(site, { name: args.name, url: `https://${args.name}.${base}/`, updatedAt: tick() })
      return ok({ site })
    }
    return refuse(`Unknown tool ${name}.`)
  }

  return { tools, call, calls, sites }
}
