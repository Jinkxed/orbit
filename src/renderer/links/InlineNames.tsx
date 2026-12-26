import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { desktopTarget } from '../../shared/orbitLinks'
import { oneLine } from '../../shared/text'
import { useCovered, useSetupCovers } from '../state/covered'
import { visibleReads } from '../state/visibleReads'
import { addressOf, keyOf, lookup, type Directory } from './directory'

/** Identical links in open messages share the work, and a later visit can read current titles. */
function sharePending<Input, Value>(keyOf: (input: Input) => string, read: (input: Input) => Promise<Value>) {
  const pending = new Map<string, Promise<Value>>()
  return (input: Input) => {
    const key = keyOf(input)
    const existing = pending.get(key)
    if (existing) return existing
    const next = read(input).finally(() => { pending.delete(key) })
    pending.set(key, next)
    return next
  }
}

function createReader(bridge: Directory['bridge'], latest: () => Directory) {
  const api = bridge.links
  if (!api) return null
  // Concurrent labels in one snapshot share lookup's Plan time zone. Release it after the batch.
  let batch: { data: Directory; read: ReturnType<typeof lookup> } | undefined
  let pending = 0
  return {
    // Include outstanding address reads, even when the first title resolves before the next key.
    retain() {
      pending++
      return () => { if (--pending === 0) batch = undefined }
    },
    address: sharePending((href: string) => href, href => addressOf(api, href)),
    title: sharePending(keyOf, async item => {
      const data = latest()
      if (batch?.data !== data) batch = { data, read: lookup(data, 'inline') }
      const choice = await batch.read(item)
      return oneLine(choice?.name ?? null, 60)
    }),
  }
}

type Reader = ReturnType<typeof createReader>
const Names = createContext<Reader>(null)
const SiteNames = createContext<Reader>(null)

export function InlineNamesProvider({ data, children }: { data: Directory; children: ReactNode }) {
  const latest = useRef(data)
  useLayoutEffect(() => { latest.current = data }, [data])
  const { bridge } = data
  const reader = useMemo(() => createReader(bridge, () => latest.current), [bridge])
  const [siteAccount, setSiteAccount] = useState(0)
  useEffect(() => bridge.onChange(event => {
    if (event.kind === 'sites' && event.accountChanged) setSiteAccount(account => account + 1)
  }), [bridge])
  // Replacing this reader also discards site names and in-flight answers from the old account.
  const siteReader = useMemo(() => createReader(bridge, () => latest.current), [bridge, siteAccount])
  return <Names.Provider value={reader}><SiteNames.Provider value={siteReader}>{children}</SiteNames.Provider></Names.Provider>
}

export const InlineName = memo(function InlineName({ href }: { href: string }) {
  const target = desktopTarget(href)
  const reader = useContext(target?.kind === 'site' ? SiteNames : Names)
  const covered = useCovered()
  const setup = useSetupCovers()
  const [result, setResult] = useState<{ reader: Reader; href: string; title: string }>()
  const resolved = result?.reader === reader && result.href === href
  const eligible = target !== null && target.kind !== 'session'
  const queue = useRef<ReturnType<typeof visibleReads>>()
  useLayoutEffect(() => {
    if (!eligible || !reader || resolved) return
    const release = reader.retain()
    let current = true
    const reads = queue.current = visibleReads()
    reads.setActive(false)
    const finish = (title: string) => {
      if (current) reads.request(() => setResult({ reader, href, title }))
    }
    reads.request(() => {
      void reader.address(href).then(item => {
        if (!current) return
        if (!item || 'url' in item) return finish('')
        // The window can hide while the opaque address is being resolved.
        reads.request(() => { void reader.title(item).then(finish, () => finish('')) })
      }, () => finish(''))
    })
    return () => {
      current = false
      release()
      queue.current = undefined
      reads.dispose()
    }
  }, [eligible, reader, href, resolved])
  useLayoutEffect(() => { queue.current?.setActive(!covered && !setup) })
  return (resolved && result.title) || href
})
