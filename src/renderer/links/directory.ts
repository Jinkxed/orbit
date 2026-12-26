import { loadAgentGroups } from '../agents/groupStorage'
import { dayLabel } from '../../shared/dates'
import { accountMeetings, planBlock, planSchedule, planTimeZone } from '../../shared/planDay'
import { SCHEDULE_KEY } from '../../shared/schedule'
import { dayStorageKey, readDayLocal, type DayStorage } from '../plan/DayStorage'
import { rowUrl } from '../../shared/board'
import { sessionLinkLabel } from '../sessionNames'
import { desktopTarget, orbitUrl, parseOrbitUrl } from '../../shared/orbitLinks'
import { rowTitle } from '../../shared/outside'
import { collectionPinKey } from '../../shared/siteGroups'
import type { OrbitBridge } from '../../shared/types'
import type { ShiftsState } from '../../shared/shifts'
import type { useOrbit } from '../state/useOrbit'
import type { Address } from './LinkActions'

export type Meeting = { id: string; title: string; aliases?: string[] }
export type Directory = {
  bridge: OrbitBridge
  orbit: ReturnType<typeof useOrbit>
  shifts: ShiftsState | null
  meetings: Meeting[]
}
export type LinkAPI = NonNullable<OrbitBridge['links']>
export type Choice = { aliases?: string[]; name: string; address: Address; landing?: string; detail?: string }
export const keyOf = (address: Address) => 'url' in address ? address.url : JSON.stringify([address.kind, address.objectKey])
export const urlOf = async (links: LinkAPI, address: Address) => 'url' in address
  ? address.url : links.address(address.kind, address.objectKey)

export async function addressOf(api: LinkAPI, url: string): Promise<Address | null> {
  const target = desktopTarget(url)
  if (!target) return null
  if (target.kind === 'session') return { url: orbitUrl(target)! }
  const key = await api.key(url)
  return key ? { kind: target.kind, objectKey: key } : null
}

/** Snapshot only on an explicit picker request. No network refresh, session histories or per-row IPC. */
export async function directory(data: Directory, kind?: string): Promise<Map<string, Choice>> {
  const { bridge, orbit, meetings, shifts } = data
  const choices = new Map<string, Choice>()
  const add = (address: Address, name: string, extra?: Partial<Choice>) =>
    choices.set(keyOf(address), { name, address, ...extra })
  const want = (name: string) => !kind || name === kind
  if (want('session')) for (const row of orbit.projection.rows) {
    const url = rowUrl(row)
    if (url) add({ url }, rowTitle(row))
  }
  if (want('task')) for (const task of orbit.todos) {
    if (task.state !== 'dismissed') add({ kind: 'task', objectKey: task.id }, task.text)
  }
  if (want('group')) {
    for (const g of shifts?.groups ?? []) add({ kind: 'group', objectKey: 'shift:' + g.id }, g.name)
    for (const g of orbit.boardLayout.groups) add({ kind: 'group', objectKey: 'session:' + g.id }, g.label)
    for (const g of orbit.taskGroups) add({ kind: 'group', objectKey: 'task:' + g.id }, g.name)
    const layout = await bridge.sites?.layout?.().catch(() => null)
    for (const g of layout?.groups ?? []) add({ kind: 'group', objectKey: 'site:' + g.id }, g.label)
    for (const g of loadAgentGroups()) add({ kind: 'group', objectKey: 'agent:' + g.id }, g.label)
  }
  if (want('meeting')) {
    const saved = meetings.length ? null : readDayLocal<DayStorage | null>(dayStorageKey, null)
    const items = saved ? [...accountMeetings(saved.accounts.find(a => a.key === saved.active))
      .filter(m => m.kind !== 'protected'), ...saved.adHoc] : meetings
    for (const item of items) {
      const address = { kind: 'meeting', objectKey: item.id } as const
      add(address, item.title, { aliases: item.aliases })
      if (kind) for (const alias of item.aliases ?? []) {
        choices.set(keyOf({ kind: 'meeting', objectKey: alias }), { address, name: item.title, aliases: item.aliases })
      }
    }
  }
  if (want('shift') && shifts) for (const run of [...shifts.active, ...shifts.past]) add({ kind: 'shift', objectKey: run.id }, run.name)
  if (want('site')) {
    const sites = await bridge.sites?.list?.().catch(() => null)
    for (const site of sites?.sites ?? []) add({ kind: 'site', objectKey: site.key }, site.title)
    for (const collection of sites?.collections ?? []) for (const site of collection.sites) {
      add({ kind: 'site', objectKey: collectionPinKey(collection, site) }, site.title, { landing: site.key })
    }
  }
  if (want('agent')) {
    const managed = await bridge.portable?.list(undefined, 'status').catch(() => null)
    for (const draft of managed?.drafts ?? []) add({ kind: 'agent', objectKey: draft.id }, draft.definition.name)
  }
  if (want('reminder')) for (const r of await bridge.links?.reminders() ?? []) {
    add({ kind: 'reminder', objectKey: r.id }, r.message, { detail: new Date(r.dueAt).toLocaleString() })
  }
  return choices
}

/** Resolve only requested endpoints. Share expensive lists within one panel read. */
export function lookup(data: Directory, mode: 'navigation' | 'inline' = 'navigation') {
  const byKind = new Map<string, Promise<Map<string, Choice>>>()
  let planZone: Promise<string> | undefined
  const { bridge, orbit, shifts, meetings } = data
  const inline = mode === 'inline'
  return async (address: Address): Promise<Choice | undefined> => {
    if ('url' in address) {
      if (inline) return undefined
      const session = parseOrbitUrl(address.url)
      const name = session && orbit.projection.sessionName(session)
      if (name) return { address, name }
      if (session && await bridge.isDismissedSessionLink(address.url)) return { address, name: sessionLinkLabel(session, null) }
      return undefined
    }
    const { kind, objectKey } = address
    if (kind === 'task') {
      const name = await bridge.links?.task(objectKey)
      return name ? { address, name } : undefined
    }
    if (kind === 'meeting' && objectKey.startsWith('plan-')) {
      if (objectKey.startsWith('plan-focus-')) {
        planZone ??= bridge.settings.get(SCHEDULE_KEY).then(raw => planTimeZone(planSchedule(raw)?.timeZone))
      }
      const zone = await planZone ?? 'UTC'
      const block = planBlock(objectKey, zone)
      if (block) {
        const time = block.start === undefined ? '' : ' · ' + new Date(block.start).toLocaleTimeString(undefined, { timeZone: zone, hour: 'numeric', minute: '2-digit' })
        return { address, name: block.title + ' · ' + dayLabel(block.day, '', true) + time }
      }
    }
    if (kind === 'agent') {
      const managed = await bridge.portable?.list([objectKey], 'status').catch(() => null)
      const draft = managed?.drafts.find(d => d.id === objectKey)
      return draft && { address, name: draft.definition.name }
    }
    // Collection pages can lack a public URL and need their current landing key.
    if (kind === 'site' && bridge.links?.site && !objectKey.startsWith('[')) {
      const site = await bridge.links.site(objectKey)
      return site?.key === objectKey ? { address, name: site.title } : undefined
    }
    if (kind === 'shift') {
      const loaded = inline && (shifts?.active.find(r => r.id === objectKey) ?? shifts?.past.find(r => r.id === objectKey))
      if (loaded) return { address, name: loaded.name }
      const run = await bridge.shifts.run(objectKey)
      return run?.id === objectKey ? { address, name: run.name } : undefined
    }
    if (kind === 'reminder') {
      const row = (await bridge.links?.reminders([objectKey]))?.find(r => r.id === objectKey)
      return row && { address, name: row.message, detail: new Date(row.dueAt).toLocaleString() }
    }
    if (inline) {
      // Inline labels can use what the shell already holds. Opening the link can load its destination.
      let name: string | undefined
      if (kind === 'meeting') name = (meetings.find(m => m.id === objectKey) ?? meetings.find(m => m.aliases?.includes(objectKey)))?.title
      if (kind === 'group') {
        const id = objectKey.slice(objectKey.indexOf(':') + 1)
        if (objectKey.startsWith('session:')) name = orbit.boardLayout.groups.find(g => g.id === id)?.label
        if (objectKey.startsWith('task:')) name = orbit.taskGroups.find(g => g.id === id)?.name
        if (objectKey.startsWith('shift:')) name = shifts?.groups.find(g => g.id === id)?.name
        if (objectKey.startsWith('site:')) name = orbit.siteLayout?.groups.find(g => g.id === id)?.label
        if (objectKey.startsWith('agent:')) name = loadAgentGroups().find(g => g.id === id)?.label
      }
      return name ? { address, name } : undefined
    }
    const list = byKind.get(kind) ?? directory(data, kind)
    byKind.set(kind, list)
    const item = (await list).get(keyOf(address))
    if (item) return item

    // A cold link can arrive before the shell's initial lists. Check the owner before giving up.
    if (kind === 'group') {
      const id = objectKey.slice(objectKey.indexOf(':') + 1)
      const name = objectKey.startsWith('task:') ? (await bridge.tasks.groups()).groups.find(g => g.id === id)?.name
        : objectKey.startsWith('shift:') ? (await bridge.shifts.state()).groups.find(g => g.id === id)?.name
        : objectKey.startsWith('session:') ? (await bridge.board.layout()).groups.find(g => g.id === id)?.label
        : undefined
      if (name) return { address, name }
    }
    return undefined
  }
}
