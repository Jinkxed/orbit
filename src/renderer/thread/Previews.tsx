import { Button, Text } from '@orbit/design-system'
import { useEffect, useRef, useState } from 'react'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { errorMessage } from '../../shared/errors'
import type { OrbitBridge } from '../../shared/types'
import type { SessionRef } from '../../shared/thread'
import type { Preview } from '../../shared/shell'

const FAST_MS = 3000
const MAX_MS = 24_000

export function Previews({ bridge, session }: { bridge: OrbitBridge; session: SessionRef }) {
  const [previews, setPreviews] = useState<Preview[]>([])
  const covered = useCovered()
  const visible = useDocumentVisible()
  const pending = useRef<Promise<Preview[]>>()
  const { type, id } = session
  useEffect(() => {
    if (covered || !visible) {
      setPreviews([])
      return
    }
    let live = true
    let timer: ReturnType<typeof setTimeout>
    let delay = 0
    let due = 0
    const scan = async () => {
      // On uncover, wait out an old scan but never show its answer.
      if (pending.current) await pending.current
      if (!live || document.hidden) return
      pending.current = bridge.sessions.previews({ type, id }).catch(() => [])
      const next = await pending.current
      pending.current = undefined
      if (!live) return
      setPreviews((old) => JSON.stringify(old) === JSON.stringify(next) ? old : next)
      delay = next.length || !delay ? FAST_MS : Math.min(MAX_MS, delay * 2)
      due = Date.now() + delay
      timer = setTimeout(scan, delay)
    }
    // Bring a backed-off check forward once, without polling on every keystroke.
    const wake = () => {
      if (!delay) return
      delay = 0
      if (pending.current || due <= Date.now() + FAST_MS) return
      clearTimeout(timer)
      timer = setTimeout(scan, FAST_MS)
    }
    void scan()
    document.addEventListener('keydown', wake, true)
    document.addEventListener('pointerdown', wake, true)
    return () => {
      live = false
      clearTimeout(timer)
      document.removeEventListener('keydown', wake, true)
      document.removeEventListener('pointerdown', wake, true)
    }
  }, [bridge, type, id, covered, visible])
  const [error, setError] = useState('')
  if (!previews?.length) return null
  return <div style={{ display: 'flex', flexWrap: 'wrap', maxHeight: 72, overflow: 'auto' }}>
    {previews.map((preview) => (
      <Button key={preview.address} size="xs" hierarchy="ghost" title="Open local port in browser. Option-click for HTTPS."
        onClick={(e) => {
          setError('')
          void bridge.sessions.openPreview(session, preview, e.altKey).catch((err: unknown) => setError(errorMessage(err)))
        }}>Preview · {preview.address}</Button>
    ))}
    {error && <Text tone="system-destructive" variant="body-xs" role="alert">{error}</Text>}
  </div>
}
