import { Button, Text } from '@orbit/design-system'
import { useLayoutEffect, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import type { PluginSurfaceBridge } from '../../shared/plugins/surface'
import type { SessionRef } from '../../shared/thread'
import styles from './PluginSurface.module.css'

export function PluginSurface({ api, plugin, label, session, onReturn }: {
  api: PluginSurfaceBridge
  plugin: string
  label: string
  session?: SessionRef
  onReturn(ref: SessionRef | null): void
}) {
  const space = useRef<HTMLDivElement>(null)
  const activation = useRef<string | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [generation, setGeneration] = useState(0)
  const [canReturn, setCanReturn] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useLayoutEffect(() => api.onProjects?.(notice => {
    if (notice.kind === 'connectionChanged' && notice.source === plugin && notice.requestId === activation.current) {
      setGeneration(value => value + 1)
    }
  }), [api, plugin])

  useLayoutEffect(() => {
    const host = space.current
    if (!host) return
    const id = crypto.randomUUID()
    activation.current = id
    setCanReturn(false)
    setError(null)
    let ready = false
    let returnExpiry: ReturnType<typeof setTimeout> | undefined
    let lastLayout: string | undefined
    const layout = () => {
      if (!ready || activation.current !== id) return
      const covered = host.closest('[inert], [aria-hidden="true"]') ||
        document.querySelector('dialog[open], [role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"])')
      const bounds = document.hidden || covered || !host.getClientRects().length ? null : host.getBoundingClientRect()
      const rect = bounds && { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
      const key = JSON.stringify(rect)
      if (key === lastLayout) return
      lastLayout = key
      void api.layout(id, rect).catch(() => {})
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layout)
    resize?.observe(host)
    const coverage = new MutationObserver(layout)
    coverage.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['inert', 'aria-hidden', 'role', 'open', 'hidden'] })
    document.addEventListener('visibilitychange', layout)
    window.addEventListener('resize', layout)
    window.addEventListener('scroll', layout, true)
    const globalStyle = getComputedStyle(host)
    const theme = {
      mode: document.documentElement.dataset.themeKind === 'light' ? 'light' : 'dark',
      background: globalStyle.getPropertyValue('--bg-base').trim() || 'Canvas',
      foreground: globalStyle.getPropertyValue('--fg-primary').trim() || 'CanvasText',
    }
    void api.open(id, plugin, theme, session).then(({ returnAvailable }) => {
      if (activation.current !== id) return
      ready = true
      setCanReturn(returnAvailable)
      if (returnAvailable) returnExpiry = setTimeout(() => setCanReturn(false), 5 * 60_000)
      requestAnimationFrame(layout)
    }, (reason: unknown) => {
      if (activation.current === id) setError(errorMessage(reason))
    })
    return () => {
      activation.current = null
      clearTimeout(returnExpiry)
      resize?.disconnect()
      coverage.disconnect()
      document.removeEventListener('visibilitychange', layout)
      window.removeEventListener('resize', layout)
      window.removeEventListener('scroll', layout, true)
      void api.close(id).catch(() => {})
    }
  }, [api, plugin, session, generation])

  useLayoutEffect(() => { if (canReturn) button.current?.focus() }, [canReturn])

  const goBack = () => {
    const id = activation.current
    if (!id) return
    setCanReturn(false)
    void api.returnToConversation(id).then((ref) => {
      if (activation.current === id) onReturn(ref)
    }, (reason: unknown) => {
      if (activation.current === id) setError(errorMessage(reason))
    })
  }

  return (
    <section aria-label={label} className={styles.surface}>
      {canReturn && (
        <div className={styles.toolbar}>
          <Button ref={button} size="sm" hierarchy="secondary" onClick={goBack}>Return to conversation</Button>
        </div>
      )}
      {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
      <div ref={space} className={styles.guest} />
    </section>
  )
}
