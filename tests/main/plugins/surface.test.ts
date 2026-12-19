// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { conversationReturn, RETURN_LIFETIME_MS } from '../../../src/main/plugins/surface'

vi.mock('electron', () => ({ BrowserWindow: {}, ipcMain: {}, session: {}, WebContentsView: class {} }))

describe('the trusted return to a conversation', () => {
  it('maps an opaque token to the selected session exactly once', () => {
    const session = { type: 'run', id: 'selected-fixture' } as const
    const exists = vi.fn(() => true)
    const back = conversationReturn(session, exists)
    expect(back.token).not.toContain(session.id)
    expect(back.take()).toEqual(session)
    expect(back.take()).toBeNull()
    expect(exists).toHaveBeenCalledExactlyOnceWith(session)
  })

  it('expires after five minutes and cannot be redeemed if the session disappears', () => {
    const session = { type: 'outside', id: 'removed-fixture' } as const
    let now = 10
    const expired = conversationReturn(session, () => true, () => now)
    now += RETURN_LIFETIME_MS
    expect(expired.take()).toBeNull()
    const removed = conversationReturn(session, () => false)
    expect(removed.take()).toBeNull()
    expect(removed.take()).toBeNull()
  })
})
