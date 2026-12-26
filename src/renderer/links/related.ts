import { orbitUrl, targetsIn } from '../../shared/orbitLinks'
import type { LinkedWorkSource } from '../../shared/linkedWork'
import type { Address } from './LinkActions'
import { addressOf, keyOf, type Choice, type LinkAPI, type lookup } from './directory'

export interface Entry {
  url: string
  item?: Choice
  labels: Set<string>
  edges: { from: string; to: string; source: LinkedWorkSource }[]
}

/** Only the visible thread supplies candidates. Never infer a target by name or open a transcript. */
export function replyLinks(text: string): string[] {
  const urls = new Set<string>()
  for (const target of targetsIn(text)) {
    const url = orbitUrl(target)
    if (url) urls.add(url)
    if (urls.size === 8) break
  }
  return [...urls]
}

export async function readEdges(api: LinkAPI, urls: string[], origin: Address | undefined, resolve: ReturnType<typeof lookup>, active = () => true) {
  const lists = await Promise.all(urls.map(async from => ({ from, links: await api.list(from) })))
  if (!active()) return []
  const items = new Map<string, Choice | undefined>()
  const targets = new Set(lists.flatMap(list => list.links.map(link => link.url)))
  await Promise.all([...targets].map(async url => {
    const address = await addressOf(api, url)
    if (address && active()) items.set(url, await resolve(address))
  }))

  // Multiple calendar copies can gain a common UID. Retain the actual editable pairs for removal.
  const entries = new Map<string, Entry>()
  for (const { from, links } of lists) for (const link of links) {
    const item = items.get(link.url)
    const id = item ? keyOf(item.address) : link.url
    if (origin && id === keyOf(origin)) continue
    const entry: Entry = entries.get(id) ?? { url: link.url, item, labels: new Set(), edges: [] }
    if ('label' in link) entry.labels.add(link.label)
    else entry.edges.push({ from, to: link.url, source: link.source })
    entries.set(id, entry)
  }
  return [...entries.values()]
}
