import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Copy, Link2Off, Plus, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { orbitUrl, parseOrbitTarget } from '../../shared/orbitLinks'
import type { LinkedWork } from '../../shared/linkedWork'
import { DialogPortal } from '../DialogPortal'
import { useCopy } from '../state/useCopy'
import { CANCEL_LINK, OPEN_LINK, SHOW_LINKS, type Address } from './LinkActions'
import { addressOf, directory, keyOf, lookup, urlOf, type Directory, type Choice, type LinkAPI } from './directory'
import styles from './Links.module.css'

type Entry = LinkedWork & { item?: Choice; edges: { from: string; to: string }[] }
type Snapshot = { url: string; item?: Choice; entries: Entry[] }
const missing = 'This item is unavailable on this Mac.'
const kindOf = (a: Address) => 'url' in a ? 'session' : a.kind
export const LINKS_CHANGED = 'orbit-linked-work-changed'

async function snapshot(api: LinkAPI, data: Directory, address: Address): Promise<Snapshot> {
  const resolve = lookup(data)
  const item = await resolve(address)
  const url = await urlOf(api, item?.address ?? address)
  const urls = [url, ...await Promise.all((item?.aliases ?? []).map(id => api.address('meeting', id)))]
  return { url, item, entries: await readEdges(api, urls, item?.address, resolve) }
}

export async function readEdges(api: LinkAPI, urls: string[], origin: Address | undefined, resolve: ReturnType<typeof lookup>) {
  const edges = await Promise.all(urls.map(async from =>
    Promise.all((await api.list(from)).map(async link => {
      const key = await addressOf(api, link.url)
      return { ...link, from, item: key ? await resolve(key) : undefined }
    }))))
  // An occurrence can gain a common UID after links were made to separate calendar copies.
  // Keep the original endpoints for removal while presenting one relationship on either side.
  const entries = new Map<string, Entry>()
  for (const { from, ...link } of edges.flat()) {
    const id = link.item ? keyOf(link.item.address) : link.url
    if (origin && id === keyOf(origin)) continue
    const entry = entries.get(id) ?? { ...link, edges: [] }
    entry.edges.push({ from, to: link.url })
    entries.set(id, entry)
  }
  return [...entries.values()]
}

export function LinkHost({ data, navigate }: { data: Directory; navigate(item: Choice): void }) {
  const latest = useRef({ data, navigate })
  latest.current = { data, navigate }
  const [panel, setPanel] = useState<Snapshot>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const version = useRef(0)
  const opener = useRef<{ button: HTMLElement; parentMenu?: string } | null>(null)
  const close = () => { version.current++; setPanel(undefined); setError(''); setBusy(false) }

  async function run(action: (api: LinkAPI, context: Directory) => Promise<(() => void) | undefined>) {
    const ticket = ++version.current
    setBusy(true)
    setError('')
    try {
      const context = latest.current.data
      if (!context.bridge.links) throw new Error(missing)
      const apply = await action(context.bridge.links, context)
      if (version.current === ticket) apply?.()
    } catch {
      if (version.current === ticket) setError(missing)
    } finally {
      if (version.current === ticket) setBusy(false)
    }
  }

  const show = (address: Address) => run(async (api, context) => {
    const next = await snapshot(api, context, address)
    if (!next.item) throw new Error(missing)
    return () => setPanel(next)
  })
  const open = (url: string) => run(async (api, context) => {
    const address = await addressOf(api, url)
    if (!address) throw new Error(missing)
    if ('url' in address) {
      await context.bridge.openLink(address.url, null)
      return close
    }
    const item = await lookup(context)(address)
    if (!item) throw new Error(missing)
    return () => { close(); latest.current.navigate(item) }
  })
  useEffect(() => {
    const follow = (e: Event) => void open((e as CustomEvent<string>).detail)
    const inspect = (e: Event) => {
      // Capture before loading. A session can change columns while its links are read.
      const button = document.activeElement
      opener.current = button instanceof HTMLElement
        ? { button, parentMenu: button.closest<HTMLElement>('[data-parent-menu]')?.dataset.parentMenu }
        : null
      void show((e as CustomEvent<Address>).detail)
    }
    window.addEventListener(CANCEL_LINK, close)
    window.addEventListener(OPEN_LINK, follow)
    window.addEventListener(SHOW_LINKS, inspect)
    return () => {
      version.current++
      window.removeEventListener(CANCEL_LINK, close)
      window.removeEventListener(OPEN_LINK, follow)
      window.removeEventListener(SHOW_LINKS, inspect)
    }
  }, [])

  const change = (address: Address, action: 'link' | 'unlink') => run(async (api, context) => {
    if (!panel?.item) throw new Error(missing)
    if (action === 'link') {
      const key = 'url' in address ? await addressOf(api, address.url) : address
      const resolved = key && await lookup(context)(key)
      if (!resolved) throw new Error(missing)
      const id = keyOf(resolved.address)
      if (keyOf(panel.item.address) === id || panel.entries.some(e => e.item && keyOf(e.item.address) === id)) return
      const dest = await urlOf(api, resolved.address)
      await api.change(panel.url, dest, action)
      window.dispatchEvent(new CustomEvent(LINKS_CHANGED, { detail: [panel.url, dest] }))
    } else {
      const entry = panel.entries.find(e => 'url' in address && e.url === address.url)
      if (!entry) throw new Error(missing)
      for (const { from, to } of entry.edges) await api.change(from, to, action)
      window.dispatchEvent(new CustomEvent(LINKS_CHANGED, { detail: entry.edges.flatMap(e => [e.from, e.to]) }))
    }
    const next = await snapshot(api, context, panel.item.address)
    return () => setPanel(next)
  })
  if (!panel && !error) return null
  return <Dialog.Root open onOpenChange={v => { if (!v) close() }}>
    <DialogPortal>
      <Dialog.Overlay className={styles.overlay} />
      <Dialog.Content className={styles.panel} aria-describedby={undefined}
        onCloseAutoFocus={() => {
          const origin = opener.current
          opener.current = null
          if (!origin || document.activeElement !== document.body) return
          const { button, parentMenu } = origin
          // A side session may be folded away on the new card. Return to the parent menu then.
          const target = button.isConnected ? button : document.getElementById(button.id)
          if (target) target.focus()
          else if (parentMenu) document.getElementById(parentMenu)?.focus()
        }}
      >
        <div className={styles.bar}>
          <Dialog.Title>Linked work</Dialog.Title>
          <Dialog.Close aria-label="Close linked work"><X size={16}/></Dialog.Close>
        </div>
        {error && <p role="alert">{error}</p>}
        {panel && <Picker load={() => directory(latest.current.data)} key={panel.url} panel={panel} busy={busy} change={change} open={open} />}
      </Dialog.Content>
    </DialogPortal>
  </Dialog.Root>
}

function Picker({ panel, busy, change, open, load }: {
  load(): Promise<Map<string, Choice>>
  panel: Snapshot; busy: boolean
  change(address: Address, action: 'link' | 'unlink'): void
  open(url: string): void
}) {
  const { item, entries, url } = panel
  const [choices, setChoices] = useState<Map<string, Choice>>()
  const [searchError, setSearchError] = useState(false)
  const loading = useRef(false)
  const { copied, copy } = useCopy(url, 2000)
  const [query, setQuery] = useState('')
  const q = query.trim()
  const target = parseOrbitTarget(q)
  const pasted = target && orbitUrl(target)
  const existing = new Set(entries.flatMap(e => e.item ? [keyOf(e.item.address)] : []))
  if (item) existing.add(keyOf(item.address))
  const matches: Choice[] = []
  if (choices && q && !/^orbit:/i.test(q)) for (const [key, row] of choices) {
    if (!existing.has(key) && (kindOf(row.address) + ' ' + row.name).toLowerCase().includes(q.toLowerCase())) matches.push(row)
    if (matches.length === 12) break
  }
  const add = (address: Address) => { change(address, 'link'); setQuery('') }
  return <>
    <div className={styles.bar}>
      <strong>{item?.name ?? 'Session'}</strong>
      <button onClick={copy}><Copy size={14}/>{copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy Orbit Link'}</button>
    </div>
    {item?.detail && <p>{item.detail}</p>}
    {item?.session && <button onClick={() => open(item.session!)}>Open original session</button>}
    <input aria-label="Find work" placeholder="Search by name or paste an Orbit link" value={query}
      onChange={e => {
        const value = e.currentTarget.value
        setQuery(value)
        if (choices || loading.current || !value.trim() || /^orbit:/i.test(value.trim())) return
        loading.current = true
        setSearchError(false)
        void load().then(setChoices, () => setSearchError(true)).finally(() => { loading.current = false })
      }}
      onKeyDown={e => {
        if (e.key !== 'Enter' || busy || !item) return
        if (pasted && pasted !== url) add({ url: pasted })
        else if (matches.length === 1) add(matches[0].address)
      }}/>
    {pasted ? <button disabled={busy || !item || pasted === url || entries.some(e => e.url === pasted)}
      onClick={() => add({ url: pasted })}><Plus size={14}/> Link {target!.kind}</button> :
      q && searchError ? <p>Couldn’t read the work list.</p> :
      q && !choices && !/^orbit:/i.test(q) ? <p>Searching…</p> :
      q && !matches.length ? <p>No matching work</p> : matches.map(m =>
      <button key={keyOf(m.address)} className={styles.result} disabled={busy || !item} onClick={() => add(m.address)}>
        <Plus size={14}/><small>{kindOf(m.address)}</small>{m.name}
      </button>)}
    <h3>Linked here · {entries.length}</h3>
    {!entries.length && <p>Link an item to find this work from either side.</p>}
    {entries.map(e => <div className={styles.bar} key={e.url}>
      <button disabled={!e.item || busy} onClick={() => open(e.url)}>
        <ArrowUpRight size={14}/>{e.item ? e.item.name : 'Unavailable item'}
      </button>
      <small>{e.source === 'agent' ? 'Agent' : 'Manual'}</small>
      <button aria-label={'Unlink ' + (e.item?.name ?? 'item')} disabled={busy} onClick={() => change({ url: e.url }, 'unlink')}>
        <Link2Off size={14}/>
      </button>
    </div>)}
  </>
}
