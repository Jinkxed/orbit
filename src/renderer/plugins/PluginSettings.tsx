import { Button, HStack, Input, Text } from '@orbit/design-system'
import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import type { InstalledPlugin, PluginPreview } from '../../shared/plugins/install'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from '../HousekeepingPicker'
import styles from '../Settings.module.css'

export function PluginSettings({ bridge }: { bridge: Pick<OrbitBridge, 'plugins' | 'onChange'> }) {
  const api = bridge.plugins
  const [installed, setInstalled] = useState<InstalledPlugin[] | null>(null)
  const [review, setReview] = useState<PluginPreview | null>(null)
  const [url, setUrl] = useState('')
  const [target, setTarget] = useState<InstalledPlugin | null>(null)
  const [busy, setBusy] = useState<'inspect' | 'change' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const urlInput = useRef<HTMLInputElement>(null)
  const operation = useRef(0)

  useEffect(() => {
    let mounted = true
    let read = 0
    const refresh = () => {
      const id = ++read
      void api.list().then((list) => {
        if (mounted && read === id) setInstalled(list)
      }, (reason: unknown) => {
        if (mounted && read === id) setError(errorMessage(reason))
      })
    }
    const unsubscribe = bridge.onChange((event) => { if (event.kind === 'plugins') refresh() })
    refresh()
    return () => {
      mounted = false
      operation.current++
      unsubscribe()
      void api.cancel().catch(() => {})
    }
  }, [api, bridge])

  const cancel = () => {
    operation.current++
    setReview(null)
    setUrl('')
    setTarget(null)
    setError(null)
    setBusy(null)
    void api.cancel().catch(() => {})
  }

  const inspect = (useCli = false) => {
    const id = ++operation.current
    setError(null)
    setBusy('inspect')
    void api.inspect(url.trim(), target?.source.pluginId, useCli).then((preview) => {
      if (operation.current === id) setReview(preview)
    }, (reason: unknown) => {
      if (operation.current === id) setError(errorMessage(reason))
    }).finally(() => {
      if (operation.current === id) setBusy(null)
    })
  }

  const change = (run: () => Promise<InstalledPlugin[]>) => {
    const id = ++operation.current
    setError(null)
    setBusy('change')
    void run().then((list) => {
      if (operation.current !== id) return
      setInstalled(list)
      setReview(null)
      setTarget(null)
      setUrl('')
    }, (reason: unknown) => {
      if (operation.current !== id) return
      setReview(null)
      setError(errorMessage(reason))
    }).finally(() => {
      if (operation.current === id) setBusy(null)
    })
  }

  return (
    <div className={styles.group}>
      {installed?.map((plugin) => (
        <section key={plugin.source.pluginId} aria-label={plugin.manifest.name} className={styles.pluginRow}>
          <div className={styles.label}>
            <Text as="h2" variant="body-emphasis-sm">{plugin.manifest.name}</Text>
            <Text as="p" variant="body-sm" tone="secondary">
              {plugin.repository} · {plugin.manifest.version} · {plugin.enabled ? 'Enabled' : 'Disabled'}
            </Text>
          </div>
          <HStack gap="gap-md" wrap>
            <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() => {
              setTarget(plugin)
              setUrl('')
              setError(null)
              urlInput.current?.focus()
            }}>Update</Button>
            <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
              change(() => api.setEnabled(plugin.source.pluginId, !plugin.enabled))
            }>{plugin.enabled ? 'Disable' : 'Enable'}</Button>
            {plugin.rollbackVersion && (
              <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
                change(() => api.rollback(plugin.source.pluginId))
              }>Roll back to {plugin.rollbackVersion}</Button>
            )}
            <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
              change(() => api.remove(plugin.source.pluginId))
            }>Remove</Button>
          </HStack>
        </section>
      ))}
      <form className={styles.pluginStack} onSubmit={(event) => {
        event.preventDefault()
        if (!busy && !review && url.trim()) inspect()
      }}>
        {installed?.length === 0 && <Text as="p" variant="body-sm" tone="secondary">No plugins installed.</Text>}
        <Text as="label" htmlFor="orbit-plugin-release-url" variant="body-emphasis-sm">
          {target ? `GitHub release URL for ${target.manifest.name}` : 'GitHub release URL'}
        </Text>
        <Input id="orbit-plugin-release-url" ref={urlInput} value={url} disabled={!!busy || !!review} onChange={(event) => setUrl(event.target.value)} />
        <HStack gap="gap-md" wrap>
          <Button size="xs" hierarchy="secondary" type="submit" disabled={!!busy || !url.trim() || !!review}>
            {busy === 'inspect' ? 'Checking release…' : 'Review release'}
          </Button>
          <Button size="xs" hierarchy="secondary" type="button" disabled={!!busy || !url.trim() || !!review} onClick={() => inspect(true)}>
            Review with GitHub CLI
          </Button>
          {!review && (busy === 'inspect' || target) && <Button size="xs" hierarchy="ghost" type="button" onClick={cancel}>Cancel</Button>}
        </HStack>
      </form>
      {error && <SettingsError error={error} />}
      {review && (
        <section aria-label="Release review" className={styles.pluginStack}>
          <Text as="h2" variant="body-emphasis-sm">{review.manifest.name} {review.manifest.version}</Text>
          {review.account && <Text as="p" variant="body-sm">GitHub CLI account @{review.account} on github.com</Text>}
          <Text as="p" variant="body-sm">Publisher {review.publisher} · {review.repository}</Text>
          <Text as="p" variant="body-sm" tone="secondary">{review.url}</Text>
          <Text as="p" variant="body-sm">Tab {review.manifest.contributes.tabs[0].label} · Home action {review.manifest.contributes['home.sessionActions'][0].label}</Text>
          <Text as="p" variant="body-sm" tone="secondary">Runs a local view and receives the Orbit theme and a temporary shortcut reference.</Text>
          {review.action === 'installed' && <Text as="p" variant="body-sm">This release is already installed.</Text>}
          <HStack gap="gap-md" wrap>
            {review.action !== 'installed' && (
              <Button size="xs" hierarchy="primary" disabled={!!busy} onClick={() => change(() => api.confirm(review.token))}>
                {review.action === 'update' ? 'Confirm update' : 'Install plugin'}
              </Button>
            )}
            <Button size="xs" hierarchy="ghost" disabled={!!busy} onClick={cancel}>Cancel review</Button>
          </HStack>
        </section>
      )}
    </div>
  )
}
