import { Button, HStack, Input, Text, VStack } from '@orbit/design-system'
import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import { keychainUnavailable, pluginKey, type InstalledPlugin, type PluginPreview } from '../../shared/plugins/install'
import { ORBIT_PLUGIN_API_VERSION } from '../../shared/plugins/manifest'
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
  const [removing, setRemoving] = useState<InstalledPlugin | null>(null)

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

  const inspect = (load: () => Promise<PluginPreview>) => {
    const id = ++operation.current
    setError(null)
    setRemoving(null)
    setBusy('inspect')
    void load().then((preview) => {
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
    setRemoving(null)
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

  const reviewRelease = (useCli = false) => inspect(() => api.inspectRelease(url.trim(), target ? pluginKey(target.source) : undefined, useCli))
  const choosingTrust = !!review?.manifest.grants && (review.action === 'install' || review.action === 'review')

  return (
    <div className={styles.group}>
      <Text as="p" variant="body-sm" tone="secondary">
        Plugin API {ORBIT_PLUGIN_API_VERSION} is experimental. Plugins may need updates as Orbit changes before API 1.0.
      </Text>
      {installed?.map((plugin) => (
        <section key={pluginKey(plugin.source)} aria-label={plugin.manifest.name} className={styles.pluginRow}>
          <div className={styles.label}>
            <Text as="h2" variant="body-emphasis-sm">{plugin.manifest.name}</Text>
            <Text as="p" variant="body-sm" tone="secondary">
              {plugin.repository} · {plugin.manifest.id} · {plugin.manifest.version} · {plugin.enabled ? 'Enabled' : 'Disabled'}
            </Text>
            {plugin.trust && (
              <Text as="p" variant="body-sm" tone="secondary">
                {plugin.trust.status === 'local' ? 'Trusted on this Mac'
                  : plugin.trust.status === 'signed' ? 'Signed approval'
                    : plugin.trust.status === 'revoked' ? 'Trust revoked' : 'Connector approval required'}
              </Text>
            )}
            {plugin.trust?.changes.map(message => <Text key={message} as="p" variant="body-sm">{message}</Text>)}
          </div>
          <HStack gap="gap-md" wrap>
            {(plugin.trust?.status === 'local' || plugin.trust?.status === 'signed') && (
              <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
                change(() => api.revokeTrust(pluginKey(plugin.source)))
              }>Revoke trust</Button>
            )}
            {(plugin.trust?.status === 'required' || plugin.trust?.status === 'revoked') &&
              (!review || pluginKey(review.source) !== pluginKey(plugin.source)) && (
              <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
                inspect(() => api.reviewInstalled(pluginKey(plugin.source)))
              }>Trust on this Mac</Button>
            )}
            {plugin.trust?.changes.includes(keychainUnavailable) && (
              <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
                change(() => api.retryTrust(pluginKey(plugin.source)))
              }>Try again</Button>
            )}
            <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() => {
              setTarget(plugin)
              setUrl('')
              setError(null)
              urlInput.current?.focus()
            }}>Update</Button>
            <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
              change(() => api.setEnabled(pluginKey(plugin.source), !plugin.enabled))
            }>{plugin.enabled ? 'Disable' : 'Enable'}</Button>
            {plugin.rollbackVersion && (
              <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
                change(() => api.rollback(pluginKey(plugin.source)))
              }>Roll back to {plugin.rollbackVersion}</Button>
            )}
            <Button size="xs" hierarchy="secondary" disabled={!!busy || !!review} onClick={() =>
              plugin.manifest.grants || plugin.hasSavedConnectorData
                ? setRemoving(plugin) : change(() => api.remove(pluginKey(plugin.source)))
            }>Remove</Button>
          </HStack>
          {removing && pluginKey(removing.source) === pluginKey(plugin.source) && (
            <VStack role="group" aria-label="Remove plugin" gap="gap-lg">
              <Text as="p" variant="body-sm">Keep links and preferences for a future install from this publisher and repository? Erasing affects all accounts. Conversations stay in Orbit.</Text>
              <HStack gap="gap-md" wrap>
                <Button size="xs" disabled={!!busy} onClick={() => setRemoving(null)}>Cancel</Button>
                <Button size="xs" disabled={!!busy} onClick={() => change(() => api.remove(pluginKey(plugin.source), true))}>Remove and keep data</Button>
                <Button size="xs" disabled={!!busy} onClick={() => change(() => api.remove(pluginKey(plugin.source), false))}>Remove and erase data</Button>
              </HStack>
            </VStack>
          )}
        </section>
      ))}
      <form className={styles.pluginStack} onSubmit={(event) => {
        event.preventDefault()
        if (!busy && !review && url.trim()) reviewRelease()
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
          <Button size="xs" hierarchy="secondary" type="button" disabled={!!busy || !url.trim() || !!review} onClick={() => reviewRelease(true)}>
            Review with GitHub CLI
          </Button>
          {!review && (busy === 'inspect' || target) && <Button size="xs" hierarchy="ghost" type="button" onClick={cancel}>Cancel</Button>}
        </HStack>
      </form>
      {error && <SettingsError error={error} />}
      {review && (
        <section aria-label="Release review" className={styles.pluginStack}>
          <Text as="h2" variant="body-emphasis-sm">
            {choosingTrust ? `Trust ${review.manifest.name} on this Mac?` : `${review.manifest.name} ${review.manifest.version}`}
          </Text>
          {review.account && <Text as="p" variant="body-sm">GitHub CLI account @{review.account} on github.com</Text>}
          <Text as="p" variant="body-sm">Publisher {review.publisher} · {review.repository}{choosingTrust ? ` · v${review.manifest.version}` : ''}</Text>
          <Text as="p" variant="body-sm" tone="secondary">Plugin ID {review.manifest.id}</Text>
          <Text as="p" variant="body-sm" tone="secondary">{review.url}</Text>
          <Text as="p" variant="body-sm">Tab {review.manifest.contributes.tabs[0].label} · Home action {review.manifest.contributes['home.sessionActions'][0].label}</Text>
          <Text as="p" variant="body-sm" tone="secondary">
            {review.manifest.grants
              ? 'Read ' + review.manifest.connector?.name + ' through Codex. Read session cards, including commands, folders and titles derived from prompts. Save links, open conversations and prepare drafts. Only you can send.'
              : 'Runs a local view and receives the Orbit theme and a temporary shortcut reference.'}
          </Text>
          {review.manifest.connector && (
            <details>
              <summary>Review allowed reads and links to {review.manifest.connector.origin}</summary>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(review.manifest.connector, null, 2)}</pre>
            </details>
          )}
          {choosingTrust && (
            <Text as="p" variant="body-sm" tone="secondary">
              Future updates to this plugin from this repository keep this access while permissions and Orbit’s connector policy stay the same.
            </Text>
          )}
          {review.trust?.changes.map(message => <Text key={message} as="p" variant="body-sm">{message}</Text>)}
          {review.action === 'update' && (review.trust?.status === 'required' || review.trust?.status === 'revoked') && (
            <Text as="p" variant="body-sm">To use the connector after updating, review access in Plugins.</Text>
          )}
          {review.action === 'installed' && <Text as="p" variant="body-sm">This release is already installed.</Text>}
          <HStack gap="gap-md" wrap>
            {choosingTrust ? (
              <>
                <Button size="xs" hierarchy="primary" disabled={!!busy} onClick={() => change(() => api.confirm(review.token, 'local'))}>
                  {review.action === 'install' ? 'Trust and install' : 'Trust on this Mac'}
                </Button>
                <Button size="xs" hierarchy="secondary" disabled={!!busy} onClick={() => change(() => api.confirm(review.token, 'signed'))}>
                  {review.action === 'install' ? 'Install with signed approval' : 'Use signed approval'}
                </Button>
              </>
            ) : review.action !== 'installed' && (
              <Button size="xs" hierarchy="primary" disabled={!!busy} onClick={() => change(() => api.confirm(review.token))}>
                {review.action === 'update' ? 'Confirm update' : 'Install plugin'}
              </Button>
            )}
            <Button size="xs" hierarchy="ghost" disabled={!!busy} onClick={cancel}>{choosingTrust ? 'Cancel' : 'Cancel review'}</Button>
          </HStack>
        </section>
      )}
    </div>
  )
}
