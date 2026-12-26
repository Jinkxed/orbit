import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { sessionLinkLabel } from '../sessionNames'
import { useCovered } from '../state/covered'
import { LINKS_CHANGED, type LinkUpdate } from './changeLink'
import { readEdges } from './related'
import { lookup, type Directory, type Meeting } from './directory'
import { requestOpenLink } from './LinkActions'
import styles from './Links.module.css'

/** Only follow edges from the selected meeting. In particular a session link never reads its transcript. */
export function MeetingLinks({ data, meeting: { id, aliases } }: { data: Directory; meeting: Meeting }) {
  const covered = useCovered()
  const latest = useRef(data)
  latest.current = data
  const api = data.bridge.links
  const [items, setItems] = useState<{ url: string; label?: string }[]>([])
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!api || covered) return
    let seq = 0
    let dirty = true
    let origins: string[] | undefined
    // A replacement can arrive before its board row. Retain its label until resolution or removal.
    const moved = new Map<string, string>()
    let labels = new Map<string, string>()
    let reading: Map<string, string> | undefined
    let loaded = false
    async function read() {
      if (!api || document.hidden || !dirty) return
      dirty = false
      const additions = new Map<string, string>()
      reading = additions
      const current = ++seq
      try {
        origins ??= await Promise.all([id, ...(aliases ?? [])].map(key => api.address('meeting', key)))
        if (current !== seq) return
        const entries = await readEdges(api, origins, { kind: 'meeting', objectKey: id }, lookup(latest.current), () => current === seq)
        if (current !== seq) return
        const next = entries.map(e => {
          const label = e.item?.name ?? additions.get(e.url) ?? moved.get(e.url)
          additions.delete(e.url)
          return { url: e.url, label }
        })
        for (const [url, label] of additions) next.push({ url, label })
        labels = new Map(next.flatMap(item => item.label ? [[item.url, item.label] as const] : []))
        if (moved.size) {
          const unresolved = new Set(entries.filter(entry => !entry.item).map(entry => entry.url))
          for (const url of moved.keys()) if (!unresolved.has(url)) moved.delete(url)
        }
        loaded = true
        setItems(next)
        setFailed(false)
      } catch { if (current === seq) { loaded = false; setFailed(true) } }
      finally { if (current === seq) reading = undefined }
    }
    const changed = (event: Event) => {
      const update = (event as CustomEvent<LinkUpdate>).detail
      if (Array.isArray(update)) {
        if (origins && !origins.some(url => update.includes(url))) return
      } else {
        if (origins && !origins.includes(update.from)) return
        if (reading && !dirty) {
          // Before origins resolve, the upcoming list will already include the new link.
          if (origins) reading.set(update.added.url, update.added.label)
          return
        }
        if (loaded && !dirty && !document.hidden && !labels.has(update.added.url)) {
          labels.set(update.added.url, update.added.label)
          setItems(previous => [...previous, update.added])
          return
        }
      }
      dirty = true
      void read()
    }
    function visibility() {
      if (document.hidden) { seq++; dirty = true }
      else void read()
    }
    const off = data.bridge.onChange(event => {
      if (event.kind === 'sites' && event.accountChanged && (reading || [...labels.keys()].some(url => url.startsWith('orbit://site/')))) {
        seq++
        setItems(previous => previous.filter(item => !item.url.startsWith('orbit://site/')))
        dirty = true
        void read()
        return
      }
      if (event.kind !== 'sessionLinksMoved' || (origins && !origins.some(url => event.neighbors.includes(url)))) return
      const label = labels.get(event.previous) ?? moved.get(event.previous)
      const link = parseOrbitUrl(event.replacement)
      if (link) moved.set(event.replacement, label ?? sessionLinkLabel(link, null))
      dirty = true
      void read()
    })
    window.addEventListener(LINKS_CHANGED, changed)
    document.addEventListener('visibilitychange', visibility)
    void read()
    return () => {
      seq++
      off()
      window.removeEventListener(LINKS_CHANGED, changed)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [id, aliases, api, covered, data.bridge])
  if (!api) return null
  if (failed) return <p role="status">Couldn’t load linked work.</p>
  return <div className={styles.related}>{items.map(item => (
    <button type="button" key={item.url} disabled={!item.label} onClick={() => requestOpenLink(item.url)}>
      <ArrowUpRight size={13} />{item.label || 'Unavailable item'}
    </button>
  ))}</div>
}
