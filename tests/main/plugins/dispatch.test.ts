// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../../deferred'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const invokes = new Map<string, Handler>()
const sends = new Map<string, Handler>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, handle: Handler) => invokes.set(name, handle),
    on: (name: string, handle: Handler) => sends.set(name, handle),
  },
}))

const { trustedHandle, trustedOn, sendToTrustedRenderers } = await import('../../../src/main/trustedIpc')
const { rendererFixture } = await import('../trustedRendererFixture')
const fixtures: ReturnType<typeof rendererFixture>[] = []
function renderer(options?: Parameters<typeof rendererFixture>[0]) {
  const fixture = rendererFixture(options)
  fixtures.push(fixture)
  return fixture
}
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.destroy()
  invokes.clear()
  sends.clear()
})

describe('private Orbit IPC', () => {
  it('recognizes the registered main document for invoke, send and broadcasts', () => {
    const trusted = renderer()
    const guest = renderer({ trusted: false })
    const foreignPage = renderer({ url: 'https://example.test/' })
    const subframe = { ...trusted.event, senderFrame: { ...trusted.event.senderFrame } }
    const read = vi.fn(() => 'synthetic reply')
    const write = vi.fn()
    trustedHandle('fixture:read', read)
    trustedOn('fixture:write', write)
    const invoke = invokes.get('fixture:read')!
    const send = sends.get('fixture:write')!
    for (const denied of [guest.event, foreignPage.event, subframe, { ...trusted.event, senderFrame: null }]) {
      if (denied === guest.event) expect(() => invoke(denied)).toThrow('Untrusted Orbit renderer')
      else expect(invoke(denied)).toBeUndefined()
      send(denied, 'synthetic input')
    }
    expect(invoke(trusted.event)).toBe('synthetic reply')
    send(trusted.event, 'synthetic input')
    expect(read).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledExactlyOnceWith(trusted.event, 'synthetic input')
    sendToTrustedRenderers('fixture:event', 'synthetic update')
    expect(trusted.sent).toEqual([['fixture:event', 'synthetic update']])
    expect(guest.sent).toEqual([])
    expect(foreignPage.sent).toEqual([])
  })

  it('rejects dispatch and delivery across same-URL reloads and accepts a reopened renderer', async () => {
    const original = renderer()
    const launch = deferred<void>()
    const response = deferred<string>()
    const pendingHandler = vi.fn()
    trustedHandle('fixture:wait', pendingHandler, launch.promise)
    trustedHandle('fixture:reply', () => response.promise)
    const pendingDispatch = invokes.get('fixture:wait')!(original.event) as Promise<unknown>
    const pendingReply = invokes.get('fixture:reply')!(original.event) as Promise<unknown>
    const dispatchError = expect(pendingDispatch).rejects.toThrow('Untrusted Orbit renderer')
    const replyError = expect(pendingReply).rejects.toThrow('Orbit renderer changed')
    original.navigate()
    sendToTrustedRenderers('fixture:event')
    expect(original.sent).toEqual([])
    original.commit()
    launch.resolve()
    response.resolve('synthetic reply')
    await dispatchError
    await replyError
    expect(pendingHandler).not.toHaveBeenCalled()
    original.destroy()
    const reopened = renderer()
    await invokes.get('fixture:wait')!(reopened.event)
    expect(pendingHandler).toHaveBeenCalledTimes(1)
  })
})
