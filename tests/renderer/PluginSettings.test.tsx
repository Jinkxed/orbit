import { connector as profile } from '../main/plugins/sampleConnector'
import { Profiler } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import sample from '../../examples/session-shortcut/manifest.json'
import { officialPlugins, type PluginCatalog } from '../../src/shared/plugins/catalog'
import { pluginKey, type InstalledPlugin, type PluginPreview } from '../../src/shared/plugins/install'
import type { PluginSettingsBridge } from '../../src/shared/plugins/install'
import { PluginSettings } from '../../src/renderer/plugins/PluginSettings'
import { PROJECT_GRANTS } from '../../src/shared/plugins/manifest'
import type { ChangeEvent } from '../../src/shared/types'

const initial = {
  source: { repositoryId: '31', ownerId: '73', pluginId: sample.id },
  publisher: 'fixture-owner',
  repository: 'fixture-owner/session-shortcut',
  url: 'https://github.com/fixture-owner/session-shortcut/releases/tag/v1.0.0',
  manifest: sample as PluginPreview['manifest'],
}
const version2 = {
  ...initial,
  manifest: { ...initial.manifest, version: '1.1.0' },
  url: initial.url.replace('v1.0.0', 'v1.1.0'),
}
const installed: InstalledPlugin = { ...initial, enabled: true, rollbackVersion: null, hasSavedConnectorData: false }

function setup(list: InstalledPlugin[] = [], catalog: PluginCatalog = { releases: {}, failed: [] }, rendered = vi.fn()) {
  const plugins: PluginSettingsBridge = {
    list: vi.fn(async () => list),
    inspectRelease: vi.fn(async () => ({ ...initial, token: 'review-one', action: 'install' as const })),
    catalog: vi.fn(async () => catalog),
    preview: async () => undefined,
    reviewInstalled: vi.fn(async () => ({ ...initial, token: 'installed-review', action: 'review' as const })),
    cancel: vi.fn(async () => {}),
    confirm: vi.fn(async () => [installed]),
    revokeTrust: vi.fn(async () => [installed]),
    retryTrust: vi.fn(async () => [installed]),
    setEnabled: vi.fn(async (_id, enabled) => [{ ...installed, enabled }]),
    rollback: vi.fn(async () => [installed]),
    remove: vi.fn(async () => []),
  }
  let listener: ((event: ChangeEvent) => void) | undefined
  const bridge = {
    plugins,
    onChange(callback: (event: ChangeEvent) => void) {
      listener = callback
      return () => { listener = undefined }
    },
  }
  return {
    plugins,
    emit: (event: ChangeEvent) => listener?.(event),
    ...render(<Profiler id="plugin-settings" onRender={rendered}><PluginSettings bridge={bridge} /></Profiler>),
  }
}

describe('Settings → Plugins', () => {
  it('opens without fetching releases and requires consent showing publisher, version and access', async () => {
    const { plugins } = setup()
    await screen.findByText('No plugins installed.')
    expect(screen.getByText(/Plugin API 0\.0\.2 is experimental/)).toBeVisible()
    expect(plugins.inspectRelease).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Add from GitHub' }))
    const field = screen.getByRole('textbox', { name: 'GitHub release URL' })
    fireEvent.change(field, { target: { value: initial.url } })
    expect(plugins.inspectRelease).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Review release' }))
    const review = await screen.findByRole('region', { name: 'Release review' })
    expect(within(review).getByText('Session shortcut 1.0.0')).toBeVisible()
    expect(within(review).getByText(/Publisher fixture-owner/)).toBeVisible()
    expect(within(review).getByText(/temporary shortcut reference/)).toBeVisible()
    expect(plugins.confirm).not.toHaveBeenCalled()
    fireEvent.click(within(review).getByRole('button', { name: 'Install plugin' }))
    await screen.findByText(/1\.0\.0 · Enabled/)
    expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('review-one')
  })

  it('uses GitHub CLI only on request and shows the account before confirmation', async () => {
    const { plugins } = setup()
    vi.mocked(plugins.inspectRelease).mockResolvedValueOnce({ ...initial, account: 'reviewer', action: 'install', token: 'private' })
    fireEvent.click(screen.getByRole('button', { name: 'Add from GitHub' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: initial.url } })
    fireEvent.click(screen.getByRole('button', { name: 'Review with GitHub CLI' }))
    const review = await screen.findByRole('region', { name: 'Release review' })
    expect(plugins.inspectRelease).toHaveBeenCalledExactlyOnceWith(initial.url, undefined, true)
    expect(within(review).getByText(/@reviewer on github.com/)).toBeVisible()
    expect(within(review).getByText(/Publisher fixture-owner/)).toBeVisible()
    expect(plugins.confirm).not.toHaveBeenCalled()
  })

  it('binds an update review to the installed ID and exposes rollback, disable, enable and remove', async () => {
    const { plugins } = setup([installed])
    vi.mocked(plugins.inspectRelease).mockResolvedValueOnce({ ...version2, token: 'update-token', action: 'update' })
    vi.mocked(plugins.confirm).mockResolvedValueOnce([{ ...installed, ...version2, rollbackVersion: '1.0.0' }])
    fireEvent.click(await screen.findByRole('button', { name: /^Session shortcut/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'GitHub release URL for Session shortcut' }), { target: { value: version2.url } })
    fireEvent.click(screen.getByRole('button', { name: 'Review release' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm update' }))
    const rollback = await screen.findByRole('button', { name: 'Roll back to 1.0.0' })
    expect(plugins.inspectRelease).toHaveBeenCalledExactlyOnceWith(version2.url, pluginKey(initial.source), false)
    expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('update-token')
    fireEvent.click(rollback)
    await screen.findByText(/1\.0\.0 · Enabled/)
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Enable' }))
    await waitFor(() => expect(plugins.setEnabled).toHaveBeenLastCalledWith(pluginKey(initial.source), true))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await screen.findByText('No plugins installed.')
    expect(plugins.rollback).toHaveBeenCalledExactlyOnceWith(pluginKey(initial.source))
    expect(plugins.remove).toHaveBeenCalledExactlyOnceWith(pluginKey(initial.source))
  })

  it.each([
    { choice: 'Remove and keep data', retain: true },
    { choice: 'Remove and erase data', retain: false },
  ])('offers $choice after an update drops connector grants', async ({ choice, retain }) => {
    const connector: InstalledPlugin = {
      ...installed, manifest: { ...installed.manifest, connector: profile, grants: PROJECT_GRANTS },
      trust: { status: 'local', changes: [] }, hasSavedConnectorData: true,
    }
    const { plugins } = setup([connector])
    vi.mocked(plugins.inspectRelease).mockResolvedValueOnce({ ...version2, token: 'update-token', action: 'update' })
    vi.mocked(plugins.confirm).mockResolvedValueOnce([{
      ...installed, ...version2, rollbackVersion: '1.0.0', hasSavedConnectorData: true,
    }])
    fireEvent.click(await screen.findByRole('button', { name: /^Session shortcut/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'GitHub release URL for Session shortcut' }), { target: { value: version2.url } })
    fireEvent.click(screen.getByRole('button', { name: 'Review release' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm update' }))
    await screen.findByText(/1\.1\.0 · Enabled/)

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    const dialog = screen.getByRole('group', { name: 'Remove plugin' })
    expect(plugins.remove).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: choice }))
    await screen.findByText('No plugins installed.')
    expect(plugins.remove).toHaveBeenCalledExactlyOnceWith(pluginKey(initial.source), retain)
  })
})

describe('connector repository approval', () => {
  const connector = {
    ...initial,
    manifest: { ...initial.manifest, name: 'Sample for Orbit', connector: profile, grants: PROJECT_GRANTS },
    trust: { status: 'required' as const, changes: [] },
  }

  it.each([false, true])('shows only requested providers during install and after approval (Claude %s)', async managed => {
    const claude = { endpoint: 'https://example.org/mcp', tool: 'GetSelf', user: 'self', workspace: 'team', args: {} }
    const manifest = { ...connector.manifest, connector: { ...profile, ...(managed && { claude }) } }
    const access = `Read sample through ${managed ? 'Codex and Claude Code' : 'Codex'}. Discover and select workspaces and users.`
    const { plugins } = setup()
    vi.mocked(plugins.inspectRelease).mockResolvedValueOnce({ ...connector, manifest, action: 'install', token: 'connector-install' })
    vi.mocked(plugins.confirm).mockResolvedValueOnce([{ ...installed, ...connector, manifest, trust: { status: 'local', changes: [] } }])
    fireEvent.click(screen.getByRole('button', { name: 'Add from GitHub' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: connector.url } })
    fireEvent.click(screen.getByRole('button', { name: 'Review release' }))
    const review = await screen.findByRole('region', { name: 'Release review' })
    expect(within(review).getByText('Trust Sample for Orbit on this Mac?')).toBeVisible()
    expect(within(review).getByText(text => text.startsWith(`${access} Read session cards`))).toBeVisible()
    expect(within(review).getByRole('button', { name: 'Install with signed approval' })).toBeEnabled()
    const approve = within(review).getByRole('button', { name: 'Trust and install' })
    expect(approve).toBeEnabled()
    fireEvent.click(approve)
    fireEvent.click(await screen.findByRole('button', { name: /^Sample for Orbit/ }))
    expect(screen.getByText(text => text.startsWith(`${access} Read session cards`))).toBeVisible()
    await waitFor(() => expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('connector-install', 'local'))
  })

  it('offers update and data removal choices for an installation with outdated grants', async () => {
    const outdated = ['sessions.cardData', 'sessions.interactive', 'connectors.read:codex-reads']
    const { plugins } = setup([{
      ...installed, ...connector, enabled: false, hasSavedConnectorData: true,
      manifest: { ...connector.manifest, grants: outdated as unknown as typeof PROJECT_GRANTS },
    }])
    fireEvent.click(await screen.findByRole('button', { name: /Sample for Orbit.*Update required/ }))
    expect(screen.getByText('Update this plugin to review its connector permissions.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Enable' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Trust on this Mac' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Roll back/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    expect(screen.getByRole('textbox', { name: 'GitHub release URL for Sample for Orbit' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove and keep data' }))
    await waitFor(() => expect(plugins.remove).toHaveBeenCalledExactlyOnceWith(pluginKey(connector.source), true))
  })

  function updateReview(trust: NonNullable<PluginPreview['trust']>) {
    const entry = { ...installed, ...connector, trust }
    const key = pluginKey(entry.source)
    const { plugins } = setup([entry], { releases: { [key]: { version: '1.1.0', url: version2.url } }, failed: [] })
    vi.mocked(plugins.inspectRelease).mockResolvedValueOnce({
      ...entry, manifest: { ...entry.manifest, version: '1.1.0' }, action: 'update', token: 'new-release',
    })
    return plugins
  }

  it.each(['local', 'signed'] as const)('keeps %s approval during a routine update', async status => {
    const plugins = updateReview({ status, changes: [] })
    fireEvent.click(await screen.findByRole('button', { name: /Update available/ }))
    const review = await screen.findByRole('region', { name: 'Release review' })
    expect(within(review).getByText(/approval carries over/)).toBeVisible()
    expect(screen.queryByRole('button', { name: /Trust|Disable/ })).toBeNull()
    fireEvent.click(within(review).getByRole('button', { name: 'Confirm update' }))
    expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('new-release')
    expect(plugins.reviewInstalled).not.toHaveBeenCalled()
  })

  it.each([
    ['Trust and update', 'local'],
    ['Update with signed approval', 'signed'],
    ['Update without trusting', undefined],
  ] as const)('offers %s in one review from a collapsed card', async (label, mode) => {
    const plugins = updateReview({ status: 'required', changes: ['Orbit connector policy changed.'] })
    expect(await screen.findByRole('button', { name: 'Trust on this Mac' })).toBeVisible()
    expect(screen.getByRole('button', { name: /^Sample for Orbit/ })).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: /Update available/ }))
    const review = await screen.findByRole('region', { name: 'Release review' })
    expect(within(review).getByText(/Read session cards/)).toBeVisible()
    expect(plugins.confirm).not.toHaveBeenCalled()
    fireEvent.click(within(review).getByRole('button', { name: label }))
    expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('new-release', ...(mode ? [mode] : []))
    expect(plugins.reviewInstalled).not.toHaveBeenCalled()
  })

  it('keeps revoked access separate from updating', async () => {
    const plugins = updateReview({ status: 'revoked', changes: [] })
    fireEvent.click(await screen.findByRole('button', { name: /Update available/ }))
    expect(await screen.findByText(/Access stays revoked/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Trust and update' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm update' }))
    expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('new-release')
  })

  it('reviews and reapproves an installed plugin, then can revoke it', async () => {
    const entry = { ...installed, ...connector,
      trust: { status: 'required' as const, changes: ['Orbit connector policy changed.'] } }
    const { plugins } = setup([entry])
    vi.mocked(plugins.reviewInstalled).mockResolvedValueOnce({ ...entry, action: 'review', token: 'installed-review' })
    vi.mocked(plugins.confirm).mockResolvedValueOnce([{ ...entry, trust: { status: 'signed', changes: [] } }])
    fireEvent.click(await screen.findByRole('button', { name: /^Sample for Orbit/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Trust on this Mac' }))
    const review = await screen.findByRole('region', { name: 'Release review' })
    expect(within(review).getByText('Orbit connector policy changed.')).toBeVisible()
    fireEvent.click(within(review).getByRole('button', { name: 'Use signed approval' }))
    const revoke = await screen.findByRole('button', { name: 'Revoke trust' })
    expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('installed-review', 'signed')
    fireEvent.click(revoke)
    await waitFor(() => expect(plugins.revokeTrust).toHaveBeenCalledExactlyOnceWith(pluginKey(entry.source)))
  })

  it('retries the saved approval after unlocking Keychain', async () => {
    const entry = { ...installed, ...connector,
      trust: { status: 'required' as const, changes: ['Unlock Keychain and try again.'] } }
    const { plugins } = setup([entry])
    fireEvent.click(await screen.findByRole('button', { name: /^Sample for Orbit/ }))
    expect(screen.getByRole('button', { name: 'Review access' })).toBeVisible()
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(plugins.retryTrust).toHaveBeenCalledExactlyOnceWith(pluginKey(entry.source)))
    expect(plugins.confirm).not.toHaveBeenCalled()
  })
})

it('keeps lookalikes custom, fetches previews only on expansion and opens a full-size preview', async () => {
  const entry = officialPlugins[0]
  const custom = { ...installed, source: { ...entry.source, ownerId: '100' },
    manifest: { ...installed.manifest, id: entry.source.pluginId, name: entry.name },
    details: { summary: 'A personal view', description: 'Display a saved view.', preview: 'preview.png' } }
  const { plugins } = setup([custom])
  plugins.preview = vi.fn(async () => 'data:image/png;base64,AAAA')
  const row = await screen.findByRole('button', { name: /Custom/ })
  expect(screen.getByRole('button', { name: /Official/ })).toBeVisible()
  expect(plugins.preview).not.toHaveBeenCalled()
  fireEvent.click(row)
  expect(screen.getByText(custom.details.description)).toBeVisible()
  fireEvent.click(await screen.findByRole('button', { name: 'View full size' }))
  expect(screen.getByRole('dialog', { name: entry.name + ' preview' })).toBeVisible()
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  fireEvent.click(row)
  expect(screen.queryByText(custom.details.description)).toBeNull()
  expect(plugins.preview).toHaveBeenCalledExactlyOnceWith(pluginKey(custom.source), custom.manifest.version)
})

it('shows a newer release while collapsed and binds review to the exact installation', async () => {
  const key = pluginKey(initial.source)
  const { plugins } = setup([installed], { releases: { [key]: { version: '1.1.0', url: version2.url } }, failed: [] })
  vi.mocked(plugins.inspectRelease).mockResolvedValueOnce({ ...version2, token: 't', action: 'update' })
  fireEvent.click(await screen.findByRole('button', { name: /Update available · 1.1.0/ }))
  expect(await screen.findByRole('button', { name: 'Confirm update' })).toBeVisible()
  expect(plugins.inspectRelease).toHaveBeenCalledExactlyOnceWith(version2.url, key, false)
  expect(plugins.confirm).not.toHaveBeenCalled()
})

it('requires the reviewed release to match the official catalog identity', async () => {
  const key = pluginKey(officialPlugins[0].source)
  const { plugins } = setup([], { releases: { [key]: { version: '1.1.0', url: version2.url } }, failed: [] })
  fireEvent.click(await screen.findByRole('button', { name: /Review install/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/)
  expect(plugins.cancel).toHaveBeenCalledTimes(1)
  expect(plugins.confirm).not.toHaveBeenCalled()
})

describe('plugin purpose finder', () => {
  const official = officialPlugins[0]
  const officialKey = pluginKey(official.source)
  const linear: InstalledPlugin = {
    ...installed,
    source: official.source,
    manifest: { ...installed.manifest, id: official.source.pluginId, name: 'Guest title', connector: profile, grants: PROJECT_GRANTS },
    details: { summary: 'Guest summary', description: 'Guest description' },
    trust: { status: 'local', changes: [] },
  }

  const search = (value: string) => {
    const input = screen.getByRole('searchbox', { name: 'Find a plugin by purpose' })
    input.focus()
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value } })
    return within(screen.getByRole('list', { name: 'Matching plugins' }))
  }

  it('finds an official plugin with no installations and keeps install review explicit', async () => {
    const { plugins } = setup([], { releases: { [officialKey]: { version: '1.0.0', url: initial.url } }, failed: [] })
    vi.mocked(plugins.inspectRelease).mockResolvedValueOnce({ ...linear, token: 'catalog-review', action: 'install' })
    await screen.findByText('No plugins installed.')
    const matches = search('link issue')
    expect(matches.getByRole('listitem')).toHaveTextContent('Available to review')
    expect(matches.getByRole('listitem')).toHaveTextContent('Link a session to a Linear issue from Home.')
    expect(plugins.list).toHaveBeenCalledTimes(1)
    expect(plugins.catalog).toHaveBeenCalledExactlyOnceWith()
    expect(plugins.inspectRelease).not.toHaveBeenCalled()
    const show = matches.getByRole('button', { name: 'Show plugin Linear for Orbit' })
    show.focus()
    expect(show).toHaveFocus()
    fireEvent.click(show, { detail: 0 })
    const card = within(screen.getByRole('region', { name: 'Linear for Orbit' }))
    expect(card.getByRole('button', { name: /^Linear for Orbit/ })).toHaveFocus()
    expect(plugins.inspectRelease).not.toHaveBeenCalled()
    fireEvent.click(card.getByRole('button', { name: /Review install/ }))
    expect(await screen.findByRole('region', { name: 'Release review' })).toBeVisible()
    expect(plugins.confirm).not.toHaveBeenCalled()
  })

  it('prefers an enabled match, keeps connector access unverified and uses official copy', async () => {
    const privatePlugin: InstalledPlugin = {
      ...installed,
      source: { ...installed.source, repositoryId: '37' },
      manifest: { ...installed.manifest, name: 'Private shortcut' },
      privateRelease: true,
    }
    const { plugins, emit } = setup([{ ...linear, enabled: false }, privatePlugin, installed])
    await screen.findByText(/1\.0\.0 · Disabled/)
    const matches = search('plugin tab')
    expect(matches.getAllByRole('heading').map((heading) => heading.textContent)).toEqual(['Session shortcut', official.name])
    expect(matches.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringContaining('Ready to use'),
      expect.stringContaining('Disabled'),
    ])
    vi.mocked(plugins.list).mockResolvedValueOnce([linear, privatePlugin, installed])
    await act(async () => emit({ kind: 'plugins' }))
    expect(matches.getAllByRole('listitem')[0]).toHaveTextContent('Enabled · Connection unverified')
    expect(matches.getAllByRole('listitem')[0]).toHaveTextContent(official.name)
    expect(matches.queryByText(/Guest/)).toBeNull()
    expect(plugins.setEnabled).not.toHaveBeenCalled()
    expect(plugins.reviewInstalled).not.toHaveBeenCalled()
    expect(plugins.inspectRelease).not.toHaveBeenCalled()
  })

  it('reports an empty release result only after the manual check finishes', async () => {
    const { plugins } = setup()
    const check = await screen.findByRole('button', { name: 'Check for release' })
    let finish!: (catalog: PluginCatalog) => void
    vi.mocked(plugins.catalog).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    fireEvent.click(check)
    expect(check).toBeDisabled()
    expect(screen.queryByText(/No release yet/)).toBeNull()
    await act(async () => finish({ releases: {}, failed: [] }))
    expect(screen.getByText(/No release yet/)).toBeVisible()
  })

  it('keeps a newer manual catalog result when an earlier broadcast finishes late', async () => {
    const { plugins, emit } = setup([installed])
    await screen.findByText(/1\.0\.0 · Enabled/)
    const key = pluginKey(initial.source)
    let finish!: (catalog: PluginCatalog) => void
    vi.mocked(plugins.catalog).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ releases: { [key]: { version: '1.1.0', url: version2.url } }, failed: [] })
    act(() => emit({ kind: 'pluginCatalog' }))
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    const update = await screen.findByRole('button', { name: /Update available · 1.1.0/ })
    await act(async () => finish({ releases: {}, failed: [] }))
    expect(update).toBeVisible()
  })

  it('defers hidden broadcasts and skips rendering unchanged snapshots', async () => {
    const rendered = vi.fn()
    const catalog = { releases: {}, failed: [] }
    const { plugins, emit } = setup([installed], catalog, rendered)
    await screen.findByText(/1\.0\.0 · Enabled/)
    search('plugin tab')
    rendered.mockClear()

    vi.mocked(plugins.list).mockResolvedValueOnce(structuredClone([installed]))
    vi.mocked(plugins.catalog).mockResolvedValueOnce(structuredClone(catalog))
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    onTestFinished(() => hidden.mockRestore())
    await act(async () => {
      for (let i = 0; i < 2; i++) {
        emit({ kind: 'plugins' })
        emit({ kind: 'pluginCatalog' })
      }
    })
    expect(plugins.list).toHaveBeenCalledTimes(1)
    expect(plugins.catalog).toHaveBeenCalledTimes(1)
    expect(rendered).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(plugins.list).toHaveBeenCalledTimes(2)
    expect(plugins.catalog).toHaveBeenCalledTimes(2)
    expect(rendered).not.toHaveBeenCalled()
  })
})
