import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { PluginSurfaceBridge } from '../../src/shared/plugins/surface'
import { PluginSurface } from '../../src/renderer/plugins/PluginSurface'

const key = '31:73:session-shortcut'

function bridge(returnAvailable: boolean) {
  const api: PluginSurfaceBridge = {
    openReference: vi.fn(),
    open: vi.fn(async () => ({ returnAvailable })),
    layout: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    returnToConversation: vi.fn(async () => ({ type: 'run' as const, id: 'fixture' })),
  }
  return api
}

describe('Orbit’s plugin surface', () => {
  it('uses the trusted return control only for an action and hands focus to it', async () => {
    const api = bridge(true)
    const onReturn = vi.fn()
    const session = { type: 'run', id: 'fixture' } as const
    const page = render(<PluginSurface api={api} plugin={key} label="Session shortcut" session={session} onReturn={onReturn} />)
    const control = await screen.findByRole('button', { name: 'Return to conversation' })
    expect(control).toHaveFocus()
    expect(api.open).toHaveBeenCalledWith(expect.any(String), key, expect.any(Object), session)
    fireEvent.click(control)
    await waitFor(() => expect(onReturn).toHaveBeenCalledExactlyOnceWith(session))
    page.unmount()
    expect(api.close).toHaveBeenCalledTimes(1)
  })

  it('opens a tab without a return control or session payload', async () => {
    const api = bridge(false)
    render(<PluginSurface api={api} plugin={key} label="Session shortcut" onReturn={vi.fn()} />)
    await waitFor(() => expect(api.open).toHaveBeenCalledWith(expect.any(String), key, expect.any(Object), undefined))
    expect(screen.queryByRole('button', { name: 'Return to conversation' })).toBeNull()
  })
})
