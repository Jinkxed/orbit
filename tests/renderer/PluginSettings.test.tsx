import { connector as profile } from '../main/plugins/sampleConnector'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import sample from '../../examples/session-shortcut/manifest.json'
import { pluginKey, type InstalledPlugin, type PluginPreview } from '../../src/shared/plugins/install'
import type { PluginSettingsBridge } from '../../src/shared/plugins/install'
import { PluginSettings } from '../../src/renderer/plugins/PluginSettings'
import { PROJECT_GRANTS } from '../../src/shared/plugins/manifest'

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

function setup(list: InstalledPlugin[] = []) {
  const plugins: PluginSettingsBridge = {
    list: vi.fn(async () => list),
    inspectRelease: vi.fn(async () => ({ ...initial, token: 'review-one', action: 'install' as const })),
    reviewInstalled: vi.fn(async () => ({ ...initial, token: 'installed-review', action: 'review' as const })),
    cancel: vi.fn(async () => {}),
    confirm: vi.fn(async () => [installed]),
    revokeTrust: vi.fn(async () => [installed]),
    retryTrust: vi.fn(async () => [installed]),
    setEnabled: vi.fn(async (_id, enabled) => [{ ...installed, enabled }]),
    rollback: vi.fn(async () => [installed]),
    remove: vi.fn(async () => []),
  }
  const bridge = { plugins, onChange: () => () => {} }
  return { plugins, ...render(<PluginSettings bridge={bridge} />) }
}

describe('Settings → Plugins', () => {
  it('opens without fetching releases and requires consent showing publisher, version and access', async () => {
    const { plugins } = setup()
    await screen.findByText('No plugins installed.')
    expect(screen.getByText(/Plugin API 0\.0\.1 is experimental/)).toBeVisible()
    expect(plugins.inspectRelease).not.toHaveBeenCalled()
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

  it('shows the approved scope and offers local trust and a separate signed choice on install', async () => {
    const { plugins } = setup()
    vi.mocked(plugins.inspectRelease).mockResolvedValueOnce({ ...connector, action: 'install', token: 'connector-install' })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: connector.url } })
    fireEvent.click(screen.getByRole('button', { name: 'Review release' }))
    const review = await screen.findByRole('region', { name: 'Release review' })
    expect(within(review).getByText('Trust Sample for Orbit on this Mac?')).toBeVisible()
    expect(within(review).getByText(/Read sample through Codex\. Read session cards/)).toBeVisible()
    expect(within(review).getByRole('button', { name: 'Install with signed approval' })).toBeEnabled()
    const approve = within(review).getByRole('button', { name: 'Trust and install' })
    expect(approve).toBeEnabled()
    fireEvent.click(approve)
    await waitFor(() => expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('connector-install', 'local'))
  })

  it('reviews and reapproves an installed plugin, then can revoke it', async () => {
    const entry = { ...installed, ...connector,
      trust: { status: 'required' as const, changes: ['Orbit connector policy changed.'] } }
    const { plugins } = setup([entry])
    vi.mocked(plugins.reviewInstalled).mockResolvedValueOnce({ ...entry, action: 'review', token: 'installed-review' })
    vi.mocked(plugins.confirm).mockResolvedValueOnce([{ ...entry, trust: { status: 'signed', changes: [] } }])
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
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(plugins.retryTrust).toHaveBeenCalledExactlyOnceWith(pluginKey(entry.source)))
    expect(plugins.confirm).not.toHaveBeenCalled()
  })
})
