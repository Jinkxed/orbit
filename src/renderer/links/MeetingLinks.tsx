import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { useCovered } from '../state/covered'
import { LINKS_CHANGED, readEdges } from './LinkedWork'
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
    async function read() {
      if (!api || document.hidden || !dirty) return
      dirty = false
      const current = ++seq
      try {
        origins ??= await Promise.all([id, ...(aliases ?? [])].map(key => api.address('meeting', key)))
        if (current !== seq) return
        const entries = await readEdges(api, origins, { kind: 'meeting', objectKey: id }, lookup(latest.current))
        const next = entries.map(e => ({ url: e.url, label: e.item?.name }))
        if (current === seq) { setItems(next); setFailed(false) }
      } catch { if (current === seq) setFailed(true) }
    }
    const changed = (event: Event) => {
      if (origins && !origins.some(url => (event as CustomEvent<string[]>).detail.includes(url))) return
      dirty = true
      void read()
    }
    function visibility() {
      if (document.hidden) { seq++; dirty = true }
      else void read()
    }
    window.addEventListener(LINKS_CHANGED, changed)
    document.addEventListener('visibilitychange', visibility)
    void read()
    return () => {
      seq++
      window.removeEventListener(LINKS_CHANGED, changed)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [id, aliases, api, covered])
  if (!api) return null
  if (failed) return <p role="status">Couldn’t load linked work.</p>
  return <div className={styles.related}>{items.map(item => (
    <button type="button" key={item.url} disabled={!item.label} onClick={() => requestOpenLink(item.url)}>
      <ArrowUpRight size={13} />{item.label || 'Unavailable item'}
    </button>
  ))}</div>
}
