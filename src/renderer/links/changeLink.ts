import type { LinkAPI } from './directory'

export const LINKS_CHANGED = 'orbit-linked-work-changed'

/** Notify once per user action, including any successful removals before a failure. */
export async function changeLinks(api: LinkAPI, pairs: { from: string; to: string }[], action: 'link' | 'unlink') {
  const changed = new Set<string>()
  try {
    for (const { from, to } of pairs) {
      if (await api.change(from, to, action)) { changed.add(from); changed.add(to) }
    }
    return changed.size > 0
  } finally {
    if (changed.size) window.dispatchEvent(new CustomEvent(LINKS_CHANGED, { detail: [...changed] }))
  }
}

export function changeLink(api: LinkAPI, from: string, to: string, action: 'link' | 'unlink') {
  return changeLinks(api, [{ from, to }], action)
}

/** The work was just created, so the open brief can append it without resolving the other links again. */
export type LinkUpdate = string[] | { from: string; added: { url: string; label: string } }

export async function linkCreatedWork(api: LinkAPI, from: string, url: string, label: string) {
  if (await api.change(from, url, 'link')) {
    window.dispatchEvent(new CustomEvent<LinkUpdate>(LINKS_CHANGED, { detail: { from, added: { url, label } } }))
  }
}
