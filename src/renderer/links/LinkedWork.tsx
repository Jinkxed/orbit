import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Copy, Link2Off, Plus, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { sessionCardKey } from '../../shared/board'
import { sessionMenuId } from '../board/boardCards'
import { desktopTarget, objectLabels, orbitUrl, parseOrbitUrl } from '../../shared/orbitLinks'
import { changeLink, changeLinks } from './changeLink'
import { readEdges, type Entry } from './related'
import { DialogPortal } from '../DialogPortal'
import { useCopy } from '../state/useCopy'
import { CANCEL_LINK, OPEN_LINK, SHOW_LINKS, type Address, type LinkRequest } from './LinkActions'
import { addressOf, directory, keyOf, lookup, urlOf, type Directory, type Choice, type LinkAPI } from './directory'
import styles from './Links.module.css'

export { LINKS_CHANGED } from './changeLink'

type Snapshot = { request: LinkRequest; url: string; item: Choice; entries: Entry[]; suggestions: Choice[] }
const missing = 'This item is unavailable on this Mac.'
const kindOf = (a: Address) => 'url' in a ? 'session' : a.kind

async function snapshot(api: LinkAPI, data: Directory, request: LinkRequest): Promise<Snapshot> {
  const { address, title, candidates } = request
  const resolve = lookup(data)
  const item = title && 'url' in address ? { address, name: title } : await resolve(address)
  if (!item) throw new Error(missing)
  const url = await urlOf(api, item.address)
  const urls = [url, ...await Promise.all((item.aliases ?? []).map(id => api.address('meeting', id)))]
  const entries = await readEdges(api, urls, item.address, resolve)
  const suggestions: Choice[] = []
  if (candidates?.length) {
    const seen = new Set([keyOf(item.address), ...entries.map(e => e.item && keyOf(e.item.address))])
    for (const candidate of candidates) {
      if (candidate === url) continue
      const key = await addressOf(api, candidate)
      const choice = key && await resolve(key)
      if (!choice || seen.has(keyOf(choice.address))) continue
      seen.add(keyOf(choice.address))
      suggestions.push(choice)
    }
  }
  return { request, url, item, entries, suggestions }
}

export function LinkHost({ data, navigate }: { data: Directory; navigate(item: Choice): void }) {
  const latest = useRef({ data, navigate })
  latest.current = { data, navigate }
  const [panel, setPanel] = useState<Snapshot>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const version = useRef(0)
  const opener = useRef<{ button: HTMLElement; parentMenu?: string; replacementMenu?: string } | null>(null)
  const close = () => { version.current++; setPanel(undefined); setError(''); setBusy(false) }

  async function run(action: (api: LinkAPI, context: Directory, current: () => boolean) => Promise<(() => void) | undefined>) {
    const ticket = ++version.current
    setBusy(true)
    setError('')
    try {
      const context = latest.current.data
      if (!context.bridge.links) throw new Error(missing)
      const apply = await action(context.bridge.links, context, () => ticket === version.current)
      if (version.current === ticket) apply?.()
    } catch {
      if (version.current === ticket) setError(missing)
    } finally {
      if (version.current === ticket) setBusy(false)
    }
  }

  const show = (request: LinkRequest) => run(async (api, context) => {
    const next = await snapshot(api, context, request)
    return () => setPanel(next)
  })
  const open = (url: string) => run(async (api, context, current) => {
    const address = await addressOf(api, url)
    if (!current()) return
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
      void show((e as CustomEvent<LinkRequest>).detail)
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

  // A panel is an editable snapshot. Discard it before a stale pair can be changed.
  useEffect(() => {
    if (!panel && !busy) return
    return data.bridge.onChange(event => {
      if (event.kind === 'sites' && event.accountChanged) return close()
      if (event.kind !== 'sessionLinksMoved') return
      const origin = opener.current
      if (origin && panel?.url === event.previous) {
        const before = parseOrbitUrl(event.previous)
        const after = parseOrbitUrl(event.replacement)
        if (before && after && origin.button.id === sessionMenuId(sessionCardKey(before.provider, before.ref))) {
          origin.replacementMenu = sessionMenuId(sessionCardKey(after.provider, after.ref))
        }
      }
      if (busy || !panel || panel.url === event.previous || panel.url === event.replacement ||
          event.neighbors.includes(panel.url) || panel.entries.some(e => e.url === event.previous) ||
          panel.request.candidates?.includes(event.previous)) close()
    })
  }, [data.bridge, panel, busy])

  const change = (address: Address, action: 'link' | 'unlink') => run(async (api, context, current) => {
    if (!panel?.item) throw new Error(missing)
    if (action === 'link') {
      const key = 'url' in address ? await addressOf(api, address.url) : address
      const resolved = key && await lookup(context)(key)
      if (!resolved) throw new Error(missing)
      const id = keyOf(resolved.address)
      if (keyOf(panel.item.address) === id || panel.entries.some(e => e.edges.length && e.item && keyOf(e.item.address) === id)) return
      const dest = await urlOf(api, resolved.address)
      if (!current()) return
      await changeLink(api, panel.url, dest, action)
    } else {
      const entry = panel.entries.find(e => 'url' in address && e.url === address.url)
      if (!entry) throw new Error(missing)
      await changeLinks(api, entry.edges, action)
    }
    if (!current()) return
    const next = await snapshot(api, context, panel.request)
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
          const { button, parentMenu, replacementMenu } = origin
          // The retiring button can still be mounted before the board patch arrives.
          if (replacementMenu) {
            const target = document.getElementById(replacementMenu) ?? (parentMenu && document.getElementById(parentMenu))
            if (target) target.focus()
            else document.querySelector('main')?.focus({ preventScroll: true })
            return
          }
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
  const target = desktopTarget(q)
  const pasted = target && orbitUrl(target)
  const existing = new Set(entries.flatMap(e => e.edges.length && e.item ? [keyOf(e.item.address)] : []))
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
    {pasted ? <button disabled={busy || !item || pasted === url || entries.some(e => e.edges.length && e.url === pasted)}
      onClick={() => add({ url: pasted })}><Plus size={14}/> Link {target!.kind}</button> :
      q && searchError ? <p>Couldn’t read the work list.</p> :
      q && !choices && !/^orbit:/i.test(q) ? <p>Searching…</p> :
      q && !matches.length ? <p>No matching work</p> : matches.map(m =>
      <button key={keyOf(m.address)} className={styles.result} disabled={busy || !item} onClick={() => add(m.address)}>
        <Plus size={14}/><small>{kindOf(m.address)}</small>{m.name}
      </button>)}
    {!q && panel.suggestions.length > 0 && <>
      <h3>From the latest reply</h3>
      {panel.suggestions.map(m => <button key={keyOf(m.address)} className={styles.result} disabled={busy}
        onClick={() => add(m.address)}><Plus size={14}/> Link {kindOf(m.address)} · {m.name}</button>)}
    </>}
    {!entries.length && <p>Link an item to find this work from either side.</p>}
    {Array.from(groupEntries(entries), ([label, rows]) => <section key={label}>
      <h3>{label} · {rows.length}</h3>
      {rows.map(e => <div className={styles.bar} key={e.url}>
        <button disabled={!e.item || busy} onClick={() => open(e.url)}>
          <ArrowUpRight size={14}/>{e.item ? e.item.name : 'Unavailable item'}
        </button>
        <small>{[...e.labels, ...new Set(e.edges.map(pair => pair.source === 'agent' ? 'Agent' : 'Manual'))].join(' · ')}</small>
        {e.edges.length > 0 && <button aria-label={'Unlink ' + (e.item?.name ?? 'item')} disabled={busy}
          onClick={() => change({ url: e.url }, 'unlink')}><Link2Off size={14}/></button>}
      </div>)}
    </section>)}
  </>
}

function groupEntries(entries: Entry[]) {
  const groups = new Map<string, Entry[]>()
  for (const entry of entries) {
    const kind = entry.item && kindOf(entry.item.address)
    const label = kind === 'session' ? 'Sessions' : kind && objectLabels[kind] || 'Unavailable'
    const rows = groups.get(label) ?? []
    rows.push(entry)
    groups.set(label, rows)
  }
  return groups
}
