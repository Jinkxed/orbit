import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import sample from '../../examples/session-shortcut/manifest.json'
import type { InstalledPlugin, PluginPreview } from '../../src/shared/plugins/install'
import type { PluginSettingsBridge } from '../../src/shared/plugins/install'
import { PluginSettings } from '../../src/renderer/plugins/PluginSettings'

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
const installed: InstalledPlugin = { ...initial, enabled: true, rollbackVersion: null }

function setup(list: InstalledPlugin[] = []) {
  const plugins: PluginSettingsBridge = {
    list: vi.fn(async () => list),
    inspect: vi.fn(async () => ({ ...initial, token: 'review-one', action: 'install' as const })),
    cancel: vi.fn(async () => {}),
    confirm: vi.fn(async () => [installed]),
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
    expect(plugins.inspect).not.toHaveBeenCalled()
    const field = screen.getByRole('textbox', { name: 'GitHub release URL' })
    fireEvent.change(field, { target: { value: initial.url } })
    expect(plugins.inspect).not.toHaveBeenCalled()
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
    vi.mocked(plugins.inspect).mockResolvedValueOnce({ ...initial, account: 'reviewer', action: 'install', token: 'private' })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: initial.url } })
    fireEvent.click(screen.getByRole('button', { name: 'Review with GitHub CLI' }))
    const review = await screen.findByRole('region', { name: 'Release review' })
    expect(plugins.inspect).toHaveBeenCalledExactlyOnceWith(initial.url, undefined, true)
    expect(within(review).getByText(/@reviewer on github.com/)).toBeVisible()
    expect(within(review).getByText(/Publisher fixture-owner/)).toBeVisible()
    expect(plugins.confirm).not.toHaveBeenCalled()
  })

  it('binds an update review to the installed ID and exposes rollback, disable, enable and remove', async () => {
    const { plugins } = setup([installed])
    vi.mocked(plugins.inspect).mockResolvedValueOnce({ ...version2, token: 'update-token', action: 'update' })
    vi.mocked(plugins.confirm).mockResolvedValueOnce([{ ...version2, enabled: true, rollbackVersion: '1.0.0' }])
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'GitHub release URL for Session shortcut' }), { target: { value: version2.url } })
    fireEvent.click(screen.getByRole('button', { name: 'Review release' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm update' }))
    const rollback = await screen.findByRole('button', { name: 'Roll back to 1.0.0' })
    expect(plugins.inspect).toHaveBeenCalledExactlyOnceWith(version2.url, sample.id, false)
    expect(plugins.confirm).toHaveBeenCalledExactlyOnceWith('update-token')
    fireEvent.click(rollback)
    await screen.findByText(/1\.0\.0 · Enabled/)
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Enable' }))
    await waitFor(() => expect(plugins.setEnabled).toHaveBeenLastCalledWith(sample.id, true))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await screen.findByText('No plugins installed.')
    expect(plugins.rollback).toHaveBeenCalledExactlyOnceWith(sample.id)
    expect(plugins.remove).toHaveBeenCalledExactlyOnceWith(sample.id)
  })
})
