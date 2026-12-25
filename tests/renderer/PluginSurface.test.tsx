import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

  it('replaces only the matching activation after a connection change', async () => {
    const api = bridge(false)
    const listen = vi.fn<NonNullable<PluginSurfaceBridge['onProjects']>>(() => () => {})
    api.onProjects = listen
    render(<PluginSurface api={api} plugin={key} label="Sample" onReturn={vi.fn()} />)
    await waitFor(() => expect(api.open).toHaveBeenCalledTimes(1))
    const requestId = vi.mocked(api.open).mock.calls[0][0]
    const notify = listen.mock.calls[0][0]
    const notice = { kind: 'connectionChanged', requestId, source: key, approvalRevision: 'revision' } as const
    act(() => notify({ ...notice, source: 'other' }))
    expect(api.open).toHaveBeenCalledTimes(1)
    act(() => notify(notice))
    await waitFor(() => expect(api.open).toHaveBeenCalledTimes(2))
    expect(api.close).toHaveBeenCalledExactlyOnceWith(requestId)
    act(() => notify(notice))
    expect(api.open).toHaveBeenCalledTimes(2)
  })

  it('opens a tab without a return control or session payload', async () => {
    const api = bridge(false)
    render(<PluginSurface api={api} plugin={key} label="Session shortcut" onReturn={vi.fn()} />)
    await waitFor(() => expect(api.open).toHaveBeenCalledWith(expect.any(String), key, expect.any(Object), undefined))
    expect(screen.queryByRole('button', { name: 'Return to conversation' })).toBeNull()
  })
})

it('reports hidden and restored native guest layout for the same activation', async () => {
  const api = bridge(false)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const { container } = render(<PluginSurface api={api} plugin={key} label="Example" onReturn={vi.fn()} />)
  const guest = container.querySelector('section > div')!
  vi.spyOn(guest, 'getClientRects').mockReturnValue([{ width: 100 }] as unknown as DOMRectList)
  vi.spyOn(guest, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 100, 150))
  try {
    await waitFor(() => expect(api.layout).toHaveBeenCalledExactlyOnceWith(expect.any(String), { x: 20, y: 30, width: 100, height: 150 }))
    const id = vi.mocked(api.layout).mock.calls[0]![0]
    hidden.mockReturnValue(true)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.layout).toHaveBeenLastCalledWith(id, null)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.layout).toHaveBeenLastCalledWith(id, { x: 20, y: 30, width: 100, height: 150 })
    expect(api.open).toHaveBeenCalledTimes(1)
  } finally { hidden.mockRestore() }
})
