import { isRecord, isUuid, trimmedText } from '../../shared/guards'
import { lookupRequest, type ConnectorProfile } from '../../shared/plugins/connector'
import { isTicketStateType } from '../../shared/tickets'
import type { ReferenceAdapter } from './homeReferences'
import type { ProjectHost } from './projects'
import { createConnector } from './connector'

export function referenceAdapter(host: ProjectHost, profile: ConnectorProfile, check: () => void): ReferenceAdapter {
  const fromRead: NonNullable<ReferenceAdapter['fromRead']> = (data, account) => {
    if (!isRecord(data)) return []
    const rows = [data, ...Object.values(data).filter(Array.isArray).flat()]
    return rows.flatMap(row => {
      if (!isRecord(row) || !isUuid(row.uuid) || !Object.hasOwn(row, 'url')) return []
      const id = row.uuid.toLowerCase()
      const key = trimmedText(row.id)
      const url = trimmedText(row.url)
      if (!key || !url || !account.workspaceSlug || !/^[\w-]+$/.test(key) ||
          !URL.canParse(url) || /[\\\s]/.test(url)) return [{ id }]
      const link = new URL(url)
      const path = '/' + account.workspaceSlug + '/' + profile.path + '/' + key
      if (link.origin !== profile.origin || link.username || link.password || link.search || link.hash ||
          !(link.pathname === path || link.pathname.startsWith(path + '/'))) return [{ id }]
      return [{ id, key, url, status: trimmedText(row.status) ?? undefined,
        statusType: isTicketStateType(row.statusType) ? row.statusType : null }]
    })
  }
  return { fromRead, async resolve(scope, id, signal) {
    const controller = new AbortController()
    try {
      const channel = (host.connector ?? createConnector)(host.binary, AbortSignal.any([signal, controller.signal]), profile, check)
      const account = await channel.connect()
      if (account.workspaceId !== scope.workspaceId || account.userId !== scope.userId) throw new Error('denied')
      const result = await channel.read(lookupRequest(profile, id))
      const item = fromRead(result, account).find(entry => entry.id === id)
      return item && 'url' in item ? item : undefined
    } finally { controller.abort() }
  } }
}
