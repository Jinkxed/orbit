import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ApprovalHookSettings } from '../../src/renderer/settings/ApprovalHookSettings'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'

const toggle = () => screen.getByRole('button', { name: /^Claude approvals in Orbit:/ })
const pick = (label: string) => {
  fireEvent.click(toggle())
  fireEvent.click(screen.getByRole('option', { name: label }))
}

describe('ApprovalHookSettings', () => {
  it('is On by default and says where the hook is installed', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<ApprovalHookSettings settings={bridge.settings} approvalHook={bridge.approvalHook} />)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Installed in ~/.claude/settings.json'))
    expect(toggle()).toHaveAccessibleName('Claude approvals in Orbit: On')
  })

  it('turning it off writes the setting and shows Off; on again shows it installed', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<ApprovalHookSettings settings={bridge.settings} approvalHook={bridge.approvalHook} />)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Installed in ~/.claude/settings.json'))
    pick('Off')
    await waitFor(async () => expect(await bridge.settings.get('claude.approval_hook')).toBe('off'))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Off$/))
    expect(toggle()).toHaveAccessibleName('Claude approvals in Orbit: Off')
    pick('On')
    await waitFor(async () => expect(await bridge.settings.get('claude.approval_hook')).toBe('on'))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Installed in ~/.claude/settings.json'))
  })

  it('says when the settings file could not be read', async () => {
    const bridge = createFixtureBridge({ settings: {}, approvalHook: 'unreadable' })
    render(<ApprovalHookSettings settings={bridge.settings} approvalHook={bridge.approvalHook} />)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Could not read ~/.claude/settings.json'))
  })

  it('shows no status line when this launch does not manage the hook', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<ApprovalHookSettings settings={bridge.settings} approvalHook={{ status: async () => null, set: async () => null }} />)
    await waitFor(() => expect(toggle()).toHaveAccessibleName('Claude approvals in Orbit: On'))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('a failed pick shows the choice as it still is, and why', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    const approvalHook = { status: bridge.approvalHook.status, set: async () => Promise.reject(new Error('read-only disk')) }
    render(<ApprovalHookSettings settings={bridge.settings} approvalHook={approvalHook} />)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Installed in ~/.claude/settings.json'))
    pick('Off')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not saved: read-only disk'))
    expect(toggle()).toHaveAccessibleName('Claude approvals in Orbit: On')
    expect(await bridge.settings.get('claude.approval_hook')).toBeNull()
  })

  it('a failed read of the stored choice says so', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    const settings = { get: async () => Promise.reject(new Error('locked')), set: bridge.settings.set }
    render(<ApprovalHookSettings settings={settings} approvalHook={bridge.approvalHook} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^Could not read: locked$/))
    expect(toggle()).toHaveAccessibleName('Claude approvals in Orbit: On')
  })

  it('after a failed read the toggle shows the default, and the next pick clears the error', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    const settings = { get: async () => Promise.reject(new Error('locked')), set: bridge.settings.set }
    render(<ApprovalHookSettings settings={settings} approvalHook={bridge.approvalHook} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not read: locked'))
    pick('Off')
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Off$/))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  describe('the Codex row', () => {
    const codexToggle = () => screen.getByRole('button', { name: /^Codex approvals in Orbit:/ })
    const renderCodex = (bridge: ReturnType<typeof createFixtureBridge>) =>
      render(<ApprovalHookSettings settings={bridge.settings} approvalHook={bridge.approvalHook} provider="codex" />)

    it('is On by default and, until Codex trusts the hook, says to approve it once there', async () => {
      renderCodex(createFixtureBridge({ settings: {}, codexApprovalHook: 'needs_trust' }))
      await waitFor(() =>
        expect(screen.getByRole('status')).toHaveTextContent('Installed in ~/.codex/hooks.json. Approve it once in Codex Settings > Hooks'),
      )
      expect(codexToggle()).toHaveAccessibleName('Codex approvals in Orbit: On')
    })

    it('turning it off writes codex.approval_hook, not Claude\'s setting', async () => {
      const bridge = createFixtureBridge({ settings: {} })
      renderCodex(bridge)
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Installed in ~/.codex/hooks.json'))
      fireEvent.click(codexToggle())
      fireEvent.click(screen.getByRole('option', { name: 'Off' }))
      await waitFor(async () => expect(await bridge.settings.get('codex.approval_hook')).toBe('off'))
      expect(await bridge.settings.get('claude.approval_hook')).toBeNull()
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Off$/))
    })
  })
})
