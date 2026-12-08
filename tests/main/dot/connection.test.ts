// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type DotAccountApi, DotConnection } from '../../../src/main/dot/connection'
import type { DotApi, DotRoom, DotStopReason } from '../../../src/main/providers/dot/types'

const OWNER = { accountId: 'acct-1', userId: 'user-owner' }
const ROOM: DotRoom = { id: 'room-1', dotMemberId: 'dot-member', ownerMemberId: 'owner-member' }

let root: string
beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'orbit-dot-connection-'))))
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** A client whose every call is refused, recording what each bound copy was bound to. */
function client() {
  const bound: { account: unknown; signal: AbortSignal | undefined }[] = []
  const refuse = () => Promise.reject(new Error('no calls in this test'))
  const api = { primary: refuse, room: refuse, messages: refuse, send: refuse, upload: refuse, inspectConfirmation: refuse, answerConfirmation: refuse, realtimeUrl: refuse, task: refuse } as DotApi
  const accountApi: DotAccountApi = {
    ...api,
    boundTo: (account, signal) => {
      bound.push({ account, signal })
      return api
    },
  }
  return { accountApi, bound }
}

describe('DotConnection', () => {
  it("binds its client to its account and its own signal, and ends once: the client first, then onEnd, with the reason", () => {
    const { accountApi, bound } = client()
    const ends: { reason: DotStopReason; aborted: boolean }[] = []
    const connection: DotConnection = new DotConnection(OWNER, ROOM, {
      client: accountApi,
      dataRoot: root,
      version: '0.0.0-test',
      tasks: { onChange: () => {}, onError: () => {} },
      onEnd: (reason) => ends.push({ reason, aborted: connection.signal.aborted }),
    })
    expect(bound).toEqual([{ account: OWNER, signal: connection.signal }])
    expect(connection.ended).toBe(false)
    connection.end('replaced')
    expect(connection.ended).toBe(true)
    expect(connection.signal.reason).toBe('replaced')
    // The client was ended before onEnd heard of it: nothing waiting on it could go meanwhile.
    expect(ends).toEqual([{ reason: 'replaced', aborted: true }])
    // A second end says nothing more, whatever its reason.
    connection.end('off')
    expect(ends).toHaveLength(1)
    expect(connection.signal.reason).toBe('replaced')
  })

  it('stops its tasks and sync as it ends, even when onEnd throws', () => {
    const { accountApi } = client()
    const connection = new DotConnection(OWNER, ROOM, {
      client: accountApi,
      dataRoot: root,
      version: '0.0.0-test',
      tasks: { onChange: () => {}, onError: () => {} },
      onEnd: () => {
        throw new Error('a listener failed')
      },
    })
    const tasksStop = vi.spyOn(connection.tasks, 'stop')
    const syncStop = vi.spyOn(connection.sync, 'stop')
    expect(() => connection.end('off')).toThrow('a listener failed')
    expect(tasksStop).toHaveBeenCalledOnce()
    expect(syncStop).toHaveBeenCalledOnce()
    expect(connection.ended).toBe(true)
  })
})
