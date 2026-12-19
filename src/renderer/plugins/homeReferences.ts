import { useCallback, useEffect, useRef, useState } from 'react'
import { pluginKey, type InstalledPlugin, type PluginAccess } from '../../shared/plugins/install'
import { HOME_LABEL_LIFETIME_MS, type HomeDestination, type ProjectNotice } from '../../shared/plugins/projects'

export type References = Extract<ProjectNotice, { kind: 'labels' }>

export function mergeReferences(old: References | undefined, next: References): References {
  const expiresAt = Date.now() + HOME_LABEL_LIFETIME_MS
  const labels: HomeDestination[] = next.labels.map(label => ({ expiresAt, ...label }))
  if (next.partial && old && old.source === next.source && old.approvalRevision === next.approvalRevision &&
      old.scope.userId === next.scope.userId && old.scope.workspaceId === next.scope.workspaceId) {
    labels.push(...old.labels.filter(item => item.cardKey !== next.partial))
  }
  return { ...next, labels }
}

/** One active account per installation. A shortcut replaces only the selected family's labels. */
export function useHomeReferences() {
  const [references, setReferences] = useState<References[]>([])
  const live = useRef(references)
  live.current = references
  const clearReferences = useCallback((source: string) => {
    live.current = live.current.filter(item => item.source !== source)
    setReferences(old => old.filter(item => item.source !== source))
  }, [])
  const receiveReferences = useCallback((notice: References) => {
    setReferences(old => {
      const merged = mergeReferences(old.find(item => item.source === notice.source), notice)
      const others = old.filter(item => item.source !== notice.source)
      return merged.labels.length ? [...others, merged] : others
    })
  }, [])
  useEffect(() => {
    if (!references.length) return
    let next = Date.now() + HOME_LABEL_LIFETIME_MS
    for (const item of references) for (const label of item.labels) next = Math.min(next, label.expiresAt ?? next)
    const expiry = setTimeout(() => setReferences(old => old.flatMap(item => {
      const labels = item.labels.filter(label => label.expiresAt && label.expiresAt > Date.now())
      return labels.length ? [{ ...item, labels }] : []
    })), Math.max(0, next - Date.now()))
    return () => clearTimeout(expiry)
  }, [references])
  return { references, receiveReferences, clearReferences, current: (item: References) => live.current.includes(item) }
}

export function matchesPluginAccess(plugin: InstalledPlugin | undefined, access: Partial<PluginAccess> | null): boolean {
  return !!plugin?.enabled && !!plugin.approvalRevision && !!access &&
    plugin.approvalRevision === access.approvalRevision && pluginKey(plugin.source) === access.source
}
