import { Button, HStack, Input, Text, VStack } from '@orbit/design-system'
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import { gt } from 'semver'
import { officialPlugin, officialPlugins, type PluginCatalog } from '../../shared/plugins/catalog'
import { PluginDescription, PluginRow } from './PluginDetails'
import css from './PluginSettings.module.css'
import { errorMessage } from '../../shared/errors'
import { keychainUnavailable, needsUpdateApproval, pluginKey, type InstalledPlugin, type PluginPreview } from '../../shared/plugins/install'
import { pluginDiscoveryState, rankPluginPurposes, type PluginDiscoveryState, type PluginPurposeMatch } from '../../shared/plugins/discovery'
import { ORBIT_PLUGIN_API_VERSION, type PluginManifest } from '../../shared/plugins/manifest'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from '../settings/HousekeepingPicker'
import { FeatureQuery } from '../settings/FeatureQuery'
import finder from '../settings/FeatureFinder.module.css'
import styles from '../settings/Settings.module.css'
import { sameData } from '../state/shareRows'
import { latestRead } from '../state/useBridgeRead'
import { visibleReads } from '../state/visibleReads'

function connectorAccess({ connector }: PluginManifest) {
  if (!connector) return
  const providers = connector.claude ? 'Codex and Claude Code' : 'Codex'
  return `Read ${connector.name} through ${providers}. Discover and select workspaces and users.`
}

const purposeStatus: Record<PluginDiscoveryState, string> = {
  available: 'Available to review',
  installed: 'Ready to use',
  disabled: 'Disabled',
  incompatible: 'Update required',
  enabled: 'Enabled · Connection unverified',
  setup: 'Access review required',
  revoked: 'Access revoked',
}

const PluginPurposeFinder = memo(function PluginPurposeFinder({ installed, unavailable, cardId }: {
  installed: InstalledPlugin[] | null
  unavailable: boolean
  cardId: string
}) {
  const input = useId()
  const [query, setQuery] = useState('')
  const topic = query.trim()
  const suggestions = useMemo(() => {
    if (!topic || !installed) return []
    const byKey = new Map(installed.map((plugin) => [pluginKey(plugin.source), plugin]))
    const results = new Map<string, { name: string; matches: PluginPurposeMatch[] }>()
    for (const match of rankPluginPurposes(topic, installed)) {
      const key = pluginKey(match.source)
      const installation = byKey.get(key)
      // A private installation does not make the catalog suggestion usable or supply its details.
      if (match.state === 'available' && installation) continue
      const name = match.official ? officialPlugin(match.source)?.name : installation?.manifest.name
      if (!name) continue
      const result = results.get(key)
      if (result) result.matches.push(match)
      else results.set(key, { name, matches: [match] })
    }
    return [...results]
  }, [installed, topic])

  return (
    <section className={finder.finder} aria-labelledby={`${input}-label`}>
      <FeatureQuery id={input} label="Find a plugin by purpose" placeholder="Try linking issues or pinned projects"
        query={query} setQuery={setQuery} />
      {topic && <>
        <Text as="p" variant="body-sm" tone="secondary" role="status">
          {unavailable ? 'Plugin status unavailable.' : !installed ? 'Checking installed plugins…' : suggestions.length
            ? `${suggestions.length} ${suggestions.length === 1 ? 'plugin' : 'plugins'} found` : 'No matching plugins.'}
        </Text>
        {!!suggestions.length && <ul className={finder.results} aria-label="Matching plugins">
          {suggestions.map(([key, { name, matches }]) => (
            <li key={key} className={finder.result}>
              <div className={finder.resultCopy}>
                <div className={finder.resultTitle}>
                  <Text as="h3" variant="body-emphasis-sm">{name}</Text>
                  <Text variant="body-sm" tone="secondary">{purposeStatus[matches[0]!.state]}</Text>
                </div>
                {matches.map((match) => <Text key={match.kind} as="p" variant="body-sm">{match.summary}</Text>)}
              </div>
              <Button
                size="xs"
                hierarchy="secondary"
                aria-label={`Show plugin ${name}`}
                aria-controls={`${cardId}-${key}`}
                onClick={() => document.getElementById(`${cardId}-${key}`)?.querySelector('button')?.focus()}
              >Show plugin</Button>
            </li>
          ))}
        </ul>}
      </>}
    </section>
  )
})

export const PluginSettings = memo(function PluginSettings({ bridge }: { bridge: Pick<OrbitBridge, 'plugins' | 'onChange'> }) {
  const api = bridge.plugins
  const cardId = useId()
  const [installed, setInstalled] = useState<InstalledPlugin[] | null>(null)
  const [review, setReview] = useState<PluginPreview | null>(null)
  const [adding, setAdding] = useState(false)
  const [catalog, setCatalog] = useState<PluginCatalog>({ releases: {}, failed: [] })
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState(false)
  const reviewPanel = useRef<HTMLElement>(null)
  const [url, setUrl] = useState('')
  const [target, setTarget] = useState<InstalledPlugin | null>(null)
  const [busy, setBusy] = useState<'inspect' | 'change' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const urlInput = useRef<HTMLInputElement>(null)
  const operation = useRef(0)
  const [removing, setRemoving] = useState<InstalledPlugin | null>(null)

  const releases = useMemo(() => latestRead<PluginCatalog, { privateKey?: string }>(
    (request) => request ? api.catalog(true, request.privateKey) : api.catalog(),
    (value) => setCatalog((current) => sameData(current, value) ? current : value),
    (reason) => { setChecked(false); setError(errorMessage(reason)) },
  ), [api])

  useEffect(() => {
    const installations = latestRead(
      () => api.list(),
      (list) => setInstalled((current) => sameData(current, list) ? current : list),
      (reason) => setError(errorMessage(reason)),
    )
    const refresh = installations.reread
    const refreshCatalog = releases.reread
    const reads = visibleReads()
    const unsubscribe = bridge.onChange((event) => {
      if (event.kind === 'plugins') reads.request(refresh)
      if (event.kind === 'pluginCatalog') reads.request(refreshCatalog)
    })
    reads.request(refreshCatalog)
    reads.request(refresh)
    return () => {
      installations.dispose()
      releases.dispose()
      operation.current++
      unsubscribe()
      reads.dispose()
      void api.cancel().catch(() => {})
    }
  }, [api, bridge, releases])

  useEffect(() => {
    if (review) reviewPanel.current?.focus()
    else if (adding) urlInput.current?.focus()
  }, [adding, target, review])

  const check = async (privateKey?: string) => {
    setChecking(true)
    setError(null)
    setChecked(true)
    await releases.reread({ privateKey })
    setChecking(false)
  }

  const openForm = (plugin: InstalledPlugin | null) => {
    setTarget(plugin)
    setUrl('')
    setError(null)
    setAdding(true)
    setRemoving(null)
    urlInput.current?.focus()
  }

  const cancel = () => {
    operation.current++
    setAdding(false)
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
      setInstalled((current) => sameData(current, list) ? current : list)
      setAdding(false)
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
  const updating = review?.action === 'update'
  const choosingTrust = !!review?.manifest.grants && (review.action === 'install' || review.action === 'review'
    || (updating && needsUpdateApproval(review.trust)))
  const reviewAccess = review && connectorAccess(review.manifest)
  const permissions = reviewAccess
    ? `${reviewAccess} Read session cards, including commands, folders and titles derived from prompts. Save links, open conversations and prepare drafts. Only you can send.`
    : 'Runs a local view and receives the Orbit theme and a temporary shortcut reference.'
  const compactReview = updating && !choosingTrust

  const locked = !!busy || !!review
  const updates = installed?.filter(plugin => {
    const release = catalog.releases[pluginKey(plugin.source)]
    return release && gt(release.version, plugin.manifest.version)
  })
  const available = officialPlugins.filter(entry => !installed?.some(p => pluginKey(p.source) === pluginKey(entry.source)))
  return (
    <>
      {!review && <PluginPurposeFinder installed={installed} unavailable={!installed && !!error} cardId={cardId} />}
      {!review && <div className={css.toolbar}>
        <Text as="h2" variant="body-emphasis-sm">Installed {installed?.length}</Text>
        <HStack gap="gap-md" wrap>
          <Button size="xs" hierarchy="ghost" disabled={locked || checking} onClick={() => check()}>
            {checking ? 'Checking…' : 'Check for updates'}
          </Button>
          <Button size="xs" hierarchy="secondary" disabled={locked} onClick={() => openForm(null)}>Add from GitHub</Button>
        </HStack>
      </div>}
      {!review && checked && !checking && !catalog.failed.length && !!installed?.length && !updates?.length &&
        <Text as="p" variant="body-sm" tone="secondary" role="status">No newer releases found.</Text>}
      {!review && catalog.failed.length > 0 && <Text as="p" variant="body-sm" role="status">
        Couldn’t check some releases. Try again or use a GitHub release URL.
      </Text>}
      {busy === 'inspect' && !adding && <Button size="xs" hierarchy="ghost" onClick={cancel}>Cancel release check</Button>}
      {adding && !review && <form className={styles.pluginStack} onSubmit={(event) => {
        event.preventDefault()
        if (!busy && !review && url.trim()) reviewRelease()
      }}>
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
          <Button size="xs" hierarchy="ghost" type="button" onClick={cancel}>Cancel</Button>
        </HStack>
      </form>}
      {error && <SettingsError error={error} />}
      {review && (
        <section ref={reviewPanel} tabIndex={-1} aria-label="Release review" className={css.review}>
          <Text as="h2" variant="body-emphasis-sm">
            {choosingTrust && !updating ? `Trust ${review.manifest.name} on this Mac?` : `${review.manifest.name} ${review.manifest.version}`}
          </Text>
          {review.action === 'install' && review.details && <PluginDescription name={review.manifest.name} details={review.details} image={review.preview} api={api} />}
          {review.account && <Text as="p" variant="body-sm">GitHub CLI account @{review.account} on github.com. Orbit will use GitHub CLI to check for updates.</Text>}
          <Text as="p" variant="body-sm">Publisher {review.publisher} · {review.repository}{choosingTrust && !updating ? ` · v${review.manifest.version}` : ''}</Text>
          {updating && review.manifest.grants && (
            review.trust?.status === 'revoked' ? <Text as="p" variant="body-sm">Access stays revoked after this update.</Text>
              : review.trust?.status === 'local' || review.trust?.status === 'signed'
                ? <Text as="p" variant="body-sm">Permissions are unchanged. Your approval carries over.</Text>
                : null
          )}
          {review.trust?.changes.map(message => <Text key={message} as="p" variant="body-sm">{message}</Text>)}
          {!compactReview && <Text as="p" variant="body-sm" tone="secondary">{permissions}</Text>}
          <details open={review.action === 'install'}>
            <summary>Release details and permissions</summary>
            <Text as="p" variant="body-sm" tone="secondary">Plugin ID {review.manifest.id}</Text>
            <Text as="p" variant="body-sm" tone="secondary">{review.url}</Text>
            <Text as="p" variant="body-sm">Tab {review.manifest.contributes.tabs[0].label} · Home action {review.manifest.contributes['home.sessionActions'][0].label}</Text>
            {compactReview && <Text as="p" variant="body-sm">{permissions}</Text>}
            {review.manifest.connector && (
              <details>
                <summary>Review allowed reads and links to {review.manifest.connector.origin}</summary>
                <pre>{JSON.stringify(review.manifest.connector, null, 2)}</pre>
              </details>
            )}
          </details>
          {choosingTrust && (
            <Text as="p" variant="body-sm" tone="secondary">
              Updates keep this approval while the publisher, repository, permissions and Orbit’s connector policy stay the same.
            </Text>
          )}
          {review.action === 'installed' && <Text as="p" variant="body-sm">This release is already installed.</Text>}
          <HStack gap="gap-md" wrap>
            {choosingTrust ? (
              <>
                <Button size="xs" hierarchy="primary" disabled={!!busy} onClick={() => change(() => api.confirm(review.token, 'local'))}>
                  {updating ? 'Trust and update' : review.action === 'install' ? 'Trust and install' : 'Trust on this Mac'}
                </Button>
                <Button size="xs" hierarchy="secondary" disabled={!!busy} onClick={() => change(() => api.confirm(review.token, 'signed'))}>
                  {updating ? 'Update with signed approval' : review.action === 'install' ? 'Install with signed approval' : 'Use signed approval'}
                </Button>
                {updating && <Button size="xs" hierarchy="secondary" disabled={!!busy} onClick={() => change(() => api.confirm(review.token))}>
                  Update without trusting
                </Button>}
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
      {!review && installed?.length === 0 && <Text as="p" variant="body-sm" tone="secondary">No plugins installed.</Text>}
      {installed && installed.length > 0 && <div className={css.list} hidden={!!review}>
        {installed.map(plugin => {
          const key = pluginKey(plugin.source)
          const official = officialPlugin(plugin.source)
          const details = plugin.details ?? official
          const { name, version, contributes } = plugin.manifest
          const state = pluginDiscoveryState(plugin)
          const outdated = state === 'incompatible'
          const trust = outdated ? undefined : plugin.trust
          const needsTrust = state === 'setup' || trust?.status === 'required' || trust?.status === 'revoked'
          const lockedKeychain = trust?.changes.includes(keychainUnavailable)
          const status = state === 'installed' || state === 'enabled' ? 'Enabled' : purposeStatus[state]
          const access = connectorAccess(plugin.manifest)
          const useCli = plugin.privateRelease || catalog.privateChecks?.includes(key)
          const release = catalog.releases[key]
          const update = release && gt(release.version, version) ? release : null
          return <div key={key} id={`${cardId}-${key}`} className={css.card}><PluginRow name={name} official={!!official}
            summary={details?.summary ?? `Adds the ${contributes.tabs[0].label} tab and ${contributes['home.sessionActions'][0].label} on Home.`}
            status={<Text variant="body-sm" tone="secondary">
              {version} · {status}
              {trust?.changes.map(message => <span key={message}> · {message}</span>)}
            </Text>}
            action={!outdated && <button className={css.toggle} disabled={locked} aria-label={plugin.enabled ? 'Disable' : 'Enable'}
              aria-pressed={plugin.enabled} onClick={() => change(() => api.setEnabled(key, !plugin.enabled))} />}
            actions={(update || needsTrust || outdated) && <>
              {update && <Button size="xs" hierarchy="primary" disabled={locked} onClick={() =>
                inspect(() => api.inspectRelease(update.url, key, !!useCli))
              }>Update available · {update.version}</Button>}
              {outdated && !update && <Button size="xs" hierarchy="secondary" disabled={locked} onClick={() => openForm(plugin)}>Update</Button>}
              {lockedKeychain && <Button size="xs" hierarchy="secondary" disabled={locked} onClick={() => change(() => api.retryTrust(key))}>Try again</Button>}
              {needsTrust && <Button size="xs" hierarchy="secondary" disabled={locked} onClick={() =>
                inspect(() => api.reviewInstalled(key))
              }>{lockedKeychain ? 'Review access' : 'Trust on this Mac'}</Button>}
            </>}>
            {details && <PluginDescription key={version} name={name} details={details} installed={outdated ? undefined : plugin} api={api} />}
            <dl className={css.facts}>
              <Text as="dt" variant="body-sm" tone="secondary">Source</Text>
              <Text as="dd" variant="body-sm">{plugin.repository} · {plugin.manifest.id} · v{version}</Text>
              <Text as="dt" variant="body-sm" tone="secondary">Access</Text>
              <Text as="dd" variant="body-sm">{outdated ? 'Update this plugin to review its connector permissions.' : access
                ? `${access} Read session cards, save links, open conversations and prepare drafts.`
                : 'Runs a local view with the Orbit theme and a temporary shortcut reference.'}</Text>
              {trust && <>
                <Text as="dt" variant="body-sm" tone="secondary">Approval</Text>
                <Text as="dd" variant="body-sm">{trust.status === 'local' ? 'Trusted on this Mac'
                  : trust.status === 'signed' ? 'Signed approval'
                    : trust.status === 'revoked' ? 'Trust revoked' : 'Connector approval required'}</Text>
              </>}
            </dl>
            {catalog.failed.includes(key) && !useCli && <>
              <Text as="p" variant="body-sm">Public check failed. For a private repository, use GitHub CLI for this and future checks.</Text>
              <Button size="xs" hierarchy="secondary" disabled={locked || checking} onClick={() => check(key)}>
                Check with GitHub CLI
              </Button>
            </>}
            <HStack gap="gap-md" wrap>
              {(trust?.status === 'local' || trust?.status === 'signed') && (
                <Button size="xs" hierarchy="secondary" disabled={locked} onClick={() =>
                  change(() => api.revokeTrust(key))
                }>Revoke trust</Button>
              )}
              {(!outdated || update) && <Button size="xs" hierarchy="secondary" disabled={locked} onClick={() => openForm(plugin)}>
                {update ? 'Update from URL' : 'Update'}
              </Button>}
              {plugin.rollbackVersion && (
                <Button size="xs" hierarchy="secondary" disabled={locked} onClick={() =>
                  change(() => api.rollback(key))
                }>Roll back to {plugin.rollbackVersion}</Button>
              )}
              <Button size="xs" hierarchy="secondary" className={css.remove} disabled={locked} onClick={() =>
                plugin.manifest.grants || plugin.hasSavedConnectorData
                  ? setRemoving(plugin) : change(() => api.remove(key))
              }>Remove</Button>
            </HStack>
            {removing && pluginKey(removing.source) === key && (
              <VStack role="group" aria-label="Remove plugin" gap="gap-lg">
                <Text as="p" variant="body-sm">Keep links and preferences for a future install from this publisher and repository? Erasing affects all accounts. Conversations stay in Orbit.</Text>
                <HStack gap="gap-md" wrap>
                  <Button size="xs" disabled={!!busy} onClick={() => setRemoving(null)}>Cancel</Button>
                  <Button size="xs" disabled={!!busy} onClick={() => change(() => api.remove(key, true))}>Remove and keep data</Button>
                  <Button size="xs" disabled={!!busy} onClick={() => change(() => api.remove(key, false))}>Remove and erase data</Button>
                </HStack>
              </VStack>
            )}
          </PluginRow></div>
        })}
      </div>}
      {!review && installed && available.length > 0 && <>
        <Text as="h2" variant="body-emphasis-sm">Available from Orbit {available.length}</Text>
        <div className={css.list}>
          {available.map(entry => {
            const key = pluginKey(entry.source)
            const release = catalog.releases[key]
            return <div key={key} id={`${cardId}-${key}`} className={css.card}><PluginRow name={entry.name} official summary={entry.summary}
              action={release ? <Button size="xs" hierarchy="secondary" disabled={locked} onClick={() => inspect(async () => {
                const result = await api.inspectRelease(release.url)
                if (pluginKey(result.source) !== key) {
                  await api.cancel()
                  throw new Error('The release does not match the official plugin.')
                }
                return result
              })}>Review install · {release.version}</Button> :
                <Button size="xs" hierarchy="secondary" disabled={locked || checking} onClick={() => check()}>
                  {checked && !checking && !catalog.failed.includes(key) ? 'No release yet · Check again' : 'Check for release'}
                </Button>}>
              <PluginDescription name={entry.name} details={entry} api={api} />
              <Text as="p" variant="body-sm" tone="secondary">
                {entry.source.pluginId} · Review the publisher, version and requested access before installation.
              </Text>
            </PluginRow></div>
          })}
        </div>
      </>}
      <Text as="p" variant="body-sm" tone="secondary">
        Plugin API {ORBIT_PLUGIN_API_VERSION} is experimental. Plugins may need updates as Orbit changes before API 1.0.
      </Text>
    </>
  )
})
