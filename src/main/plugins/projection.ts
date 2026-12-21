import { isRecord, isUuid, trimmedText } from '../../shared/guards'
import type { ConnectorProfile } from '../../shared/plugins/connector'
import type { Identity } from './cards'
import { ReadDenied, readProfile, type Rules } from './profiles'

// Allow primitive leaves only. Selecting a container never exposes unselected descendants.
function project(value: unknown, paths: string[]): unknown {
  if (Array.isArray(value)) return value.map(item => project(item, paths))
  if (!isRecord(value)) return paths.includes('') || value === null ? value : undefined
  const keys = new Set(paths.map(path => path.split('.')[0]).filter(Boolean))
  return Object.fromEntries([...keys].filter(key => Object.hasOwn(value, key)).map(key => {
    const children = paths.filter(path => path.split('.')[0] === key).map(path => path.split('.').slice(1).join('.'))
    return [key, project(value[key], children)]
  }))
}

export function compileProfile(config: ConnectorProfile) {
  const observed = new Set<string>()
  const formats = {
    uuid: isUuid,
    number: (v: unknown) => typeof v === 'string' && /^(?:[A-Z0-9_]{1,32}-)?[0-9]{1,20}$/i.test(v),
    reference: (v: unknown) => isUuid(v) || (typeof v === 'string' && /^[A-Z0-9_]{1,32}-[0-9]{1,20}$/i.test(v)),
    observed: (v: unknown) => typeof v === 'string' && observed.has(v),
  }
  const rules: Record<string, Rules> = Object.fromEntries(config.operations.map(op => [op.name, {
    paged: !!op.rows,
    variants: op.variants.map(v => Object.fromEntries(Object.entries(v.args).map(([key, rule]) =>
      [key, 'const' in rule ? rule.const : formats[rule.format]]))),
  }]))
  const profile = readProfile(rules)
  function projectResponse(request: ReturnType<typeof profile.request>, data: Record<string, unknown>, account: Identity) {
    const { operation, index, next, args } = request
    if (operation === config.user) return { id: account.userId }
    if (operation === config.workspace) return { id: account.workspaceId,
      ...(account.workspaceSlug && { url: config.origin + '/' + account.workspaceSlug }) }
    const op = config.operations.find(o => o.name === operation)!
    const variant = op.variants[index]!
    const names: string[] = []
    function row(value: unknown) {
      if (!isRecord(value)) throw new Error('Invalid connector row')
      const out = project(value, variant.fields) as Record<string, unknown>
      for (const key of variant.self ?? []) {
        // A malformed membership must never fall back to the broader fields projection.
        delete out[key]
        const item = value[key]
        const me = (v: unknown) => isRecord(v) && isUuid(v.id) && v.id.toLowerCase() === account.userId
        if (Array.isArray(item) && item.every(v => isRecord(v) && isUuid(v.id))) {
          out[key] = item.some(me) ? [{ id: account.userId }] : []
        } else if (item === null || (isRecord(item) && isUuid(item.id))) {
          out[key] = me(item) ? { id: account.userId } : null
        }
      }
      const name = variant.remember && trimmedText(out[variant.remember])
      if (name && name.length <= 256) names.push(name)
      return out
    }
    // Publish selectors only after every row and the continuation have passed validation.
    function commit(result: Record<string, unknown>) {
      for (const name of names) {
        if (observed.size >= 1024) observed.delete(observed.values().next().value!)
        observed.add(name)
      }
      return result
    }
    if (!op.rows) return commit(row(data))
    const items = data[op.rows]
    const cursor = data.hasNextPage === true ? trimmedText(data.cursor) : null
    if (!Array.isArray(items) || items.length > (typeof args.limit === 'number' ? args.limit : 250) ||
        typeof data.hasNextPage !== 'boolean' || (data.hasNextPage && !cursor)) throw new Error('Invalid connector page')
    return commit({ [op.rows]: items.map(row), hasNextPage: data.hasNextPage, ...next(cursor || null) })
  }
  return {
    tools: config.operations.map(op => config.name + '.' + op.name),
    request: profile.request, projectResponse,
    clear() { observed.clear(); profile.clear() },
  }
}
