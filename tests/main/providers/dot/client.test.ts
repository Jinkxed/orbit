// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DotClient, MAX_JSON_BYTES, taskStatus } from '../../../../src/main/providers/dot/client'
import { DotAccountChangedError, DotToken, identityFromToken } from '../../../../src/main/providers/dot/auth'
import { DotError } from '../../../../src/main/providers/dot/types'
import { deferred } from '../../../deferred'
import { waitUntil } from '../../../processes'
import { ACCOUNT, DOT_MEMBER, FakeChatgpt, fakeTokens, OWNER_MEMBER, rawMessage, ROOM } from './fakes'

let server: FakeChatgpt
let tokens: ReturnType<typeof fakeTokens>
let client: DotClient

beforeEach(async () => {
  server = await FakeChatgpt.start()
  tokens = fakeTokens()
  client = new DotClient({ tokens, version: '9.8.7', apiBase: server.apiBase, tasksBase: server.tasksBase, timezoneOffsetMin: () => 300 })
})

afterEach(async () => {
  await server.close()
})

/** The rejection of `p`, which must be a DotError. */
async function dotError(p: Promise<unknown>): Promise<DotError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(DotError)
  return err as DotError
}

describe('DotClient requests', () => {
  it('sends the sign-in, account ids and an honest user agent on every call', async () => {
    await client.primary()
    const [r] = server.calls('tbo/primary')
    expect(r?.method).toBe('GET')
    expect(r?.headers['authorization']).toBe(`Bearer ${tokens.values[0]}`)
    expect(r?.headers['chatgpt-account-id']).toBe(ACCOUNT)
    expect(r?.headers['x-openai-expected-account-id']).toBe(ACCOUNT)
    expect(r?.headers['user-agent']).toBe('Orbit/9.8.7')
    // Only the task backend gets the product header.
    expect(r?.headers['x-openai-product-sku']).toBeUndefined()
  })

  it('reads the primary dot', async () => {
    expect(await client.primary()).toEqual({ roomId: ROOM, name: 'Pip', color: 'blue' })
  })

  it('reads a 404 "Not Found" on primary as no dot, and an unavailable selection too', async () => {
    server.primary = 404
    expect(await client.primary()).toBeNull()
    server.primary = { selection: { thread_id: 't', aeon_id: 'a', messaging_room_id: 'r', available: false }, profile: null }
    expect(await client.primary()).toBeNull()
  })

  it('fails on any other 404 on primary, naming the endpoint and the status', async () => {
    server.answer = () => ({ status: 404, json: { detail: 'Gone elsewhere' } })
    const err = await dotError(client.primary())
    expect(err.status).toBe(404)
    expect(err.message).toBe('GET tbo/primary: Gone elsewhere')
  })

  it('reads the room: the dot is the member with an aeon id, the owner the other', async () => {
    expect(await client.room(ROOM)).toEqual({ id: ROOM, dotMemberId: DOT_MEMBER, ownerMemberId: OWNER_MEMBER })
    expect(server.calls(`messaging/rooms/${ROOM}`)).toHaveLength(1)
  })

  it('reads a page with its cursor and limit, and maps each message', async () => {
    server.messages = [
      rawMessage(0),
      rawMessage(1, {
        task_id: 'task-1',
        content: { text: 'Done', attachments: [{ type: 'file', file_id: 'file-1', name: 'memo.pdf' }, { type: 'thread', thread_id: 'task-1' }] },
      }),
      rawMessage(2, { deleted_at: '2026-11-02T00:00:00Z' }),
      rawMessage(3, { content: { text: '', attachments: [], elicitation: { request_id: 'e1' } } }),
      rawMessage(4, { account_user_id: null, role: 'system', content: { text: null, attachments: null }, preview: 'Pip joined' }),
    ]
    const page = await client.messages(ROOM, { limit: 99, around: 'm-0002' })
    await client.messages(ROOM, { limit: 5, before: 'm-0004' })
    await client.messages(ROOM, { after: 'm-0001' })
    const [around, before, after] = server.calls(`messaging/rooms/${ROOM}/messages`).map((r) => Object.fromEntries(r.query))
    expect([around, before, after]).toEqual([
      { limit: '32', around: 'm-0002' },
      { limit: '5', before: 'm-0004' },
      { limit: '32', after: 'm-0001' },
    ])
    expect(page[0]).toEqual({
      id: 'm-0000',
      createdAt: '2026-11-01T09:00:00.000Z',
      updatedAt: '2026-11-01T09:00:00.000Z',
      authorId: OWNER_MEMBER,
      text: 'message 0',
      attachments: [],
      requestId: 'req-0',
    })
    expect(page[1]).toMatchObject({
      authorId: DOT_MEMBER,
      text: 'Done',
      taskId: 'task-1',
      attachments: [
        { kind: 'file', name: 'memo.pdf' },
        { kind: 'thread', threadId: 'task-1' },
      ],
    })
    expect(page[1]?.requestId).toBeUndefined()
    expect(page[2]?.deleted).toBe(true)
    expect(page[3]?.confirmation).toEqual({ request_id: 'e1' })
    expect(page[4]).toMatchObject({ authorId: '', text: 'Pip joined', attachments: [] })
  })

  it('posts a message with its request id as the idempotency token, and checks the echo', async () => {
    const sent = await client.send(ROOM, { text: 'Hello', fileIds: ['file-9'], requestId: 'orbit-req-1' })
    const [r] = server.calls(`messaging/rooms/${ROOM}/messages`)
    expect(r?.method).toBe('POST')
    expect(r?.headers['content-type']).toBe('application/json')
    expect(JSON.parse(r!.body.toString())).toEqual({
      content: { text: 'Hello', attachments: [{ type: 'file', file_id: 'file-9' }] },
      request_id: 'orbit-req-1',
      idempotency_token: 'orbit-req-1',
      timezone_offset_min: 300,
    })
    expect(sent).toMatchObject({ authorId: OWNER_MEMBER, text: 'Hello', requestId: 'orbit-req-1' })
  })

  it('omits attachments on a text-only send, and fails when the answer echoes another request id', async () => {
    server.answer = (r) => (r.method === 'POST' ? { status: 200, json: rawMessage(7, { request_id: 'someone-else' }) } : undefined)
    const err = await dotError(client.send(ROOM, { text: 'Hi', fileIds: [], requestId: 'orbit-req-2' }))
    expect(err.message).toMatch(/^POST messaging\/rooms\/\{room\}\/messages: .*did not echo the request id/)
    expect(JSON.parse(server.requests[0]!.body.toString()).content).toEqual({ text: 'Hi' })
  })

  it('uploads a file as multipart field "file", with a clean name', async () => {
    // The name's last path segment, control characters dropped (cleanFileName); a quote is escaped in the header.
    const out = await client.upload(ROOM, { name: 'dir/a"b\u0001.txt', mime: 'text/plain; charset=utf-8', bytes: new TextEncoder().encode('hello') })
    expect(out).toEqual({ fileId: 'file-up-1' })
    const [r] = server.calls(`messaging/rooms/${ROOM}/files`)
    expect(r?.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/)
    const body = r!.body.toString()
    expect(body).toContain('name="file"; filename="a%22b.txt"')
    expect(body).toContain('Content-Type: text/plain')
    expect(body).toContain('hello')
  })

  it('refuses a file over 20 MiB without calling', async () => {
    const err = await dotError(client.upload(ROOM, { name: 'big.bin', mime: '', bytes: new Uint8Array(20 * 1024 * 1024 + 1) }))
    expect(err.message).toMatch(/big\.bin is larger than 20 MiB/)
    expect(server.requests).toHaveLength(0)
  })

  it('inspects a confirmation: fingerprint, state, what it shows, and what Approve sends', async () => {
    const state = await client.inspectConfirmation(ROOM, 'm-0003')
    const [r] = server.calls(`messaging/rooms/${ROOM}/messages/m-0003/elicitation`)
    expect(r?.query.get('inspect')).toBe('true')
    expect(state).toMatchObject({
      fingerprint: 'fp-1',
      canRespond: true,
      title: 'Send email',
      message: 'Send the draft to Sam?',
      details: [{ label: 'To', value: 'sam@example.com' }],
      acceptContent: { confirmed: true },
    })
  })

  it('answers a confirmation once, with the fingerprint, and accepts only "applied"', async () => {
    await client.answerConfirmation(ROOM, 'm-0003', 'fp-1', 'accept', { confirmed: true })
    await client.answerConfirmation(ROOM, 'm-0003', 'fp-1', 'decline')
    const rs = server.calls(`messaging/rooms/${ROOM}/messages/m-0003/elicitation/response`)
    expect(rs.map((r) => JSON.parse(r.body.toString()))).toEqual([
      { request_fingerprint: 'fp-1', result: { action: 'accept', content: { confirmed: true }, _meta: null } },
      { request_fingerprint: 'fp-1', result: { action: 'decline', content: null, _meta: null } },
    ])
    server.answer = (r) => (r.method === 'POST' ? { status: 200, json: { status: 'stale' } } : undefined)
    const err = await dotError(client.answerConfirmation(ROOM, 'm-0003', 'fp-1', 'decline'))
    expect(err.message).toMatch(/did not apply the answer \(status stale\)/)
  })

  it('never resends a confirmation answer after a 401', async () => {
    server.unauthorized = 1
    const err = await dotError(client.answerConfirmation(ROOM, 'm-0003', 'fp-1', 'accept', {}))
    expect(err.status).toBe(401)
    expect(server.calls(`messaging/rooms/${ROOM}/messages/m-0003/elicitation/response`)).toHaveLength(1)
    expect(tokens.forced).toBe(0)
  })

  it('reads the realtime URL', async () => {
    expect(await client.realtimeUrl()).toBe(server.wsUrl)
  })

  it('reads a task from the task backend with its product header, its status from the latest turn', async () => {
    expect(await client.task('task-1')).toEqual({ id: 'task-1', title: 'Draft the memo', status: 'done', updatedAt: '2025-12-01T09:00:00.000Z' })
    const [thread] = server.calls('v1/threads/task-1')
    const [turns] = server.calls('v2/threads/task-1/turns')
    expect(thread?.host).toBe('tasks')
    expect(thread?.headers['x-openai-product-sku']).toBe('unknown')
    expect(thread?.headers['chatgpt-account-id']).toBe(ACCOUNT)
    expect(Object.fromEntries(turns!.query)).toEqual({ limit: '1', sortDirection: 'desc', itemsView: 'notLoaded' })
  })

  it('takes an active task from the thread alone', async () => {
    server.answer = (r) =>
      r.path === 'v1/threads/task-1' ? { status: 200, json: { thread: { id: 'task-1', status: { type: 'active', activeFlags: ['waitingOnApproval'] }, updatedAt: '2026-11-01T09:00:00Z' } } } : undefined
    expect(await client.task('task-1')).toMatchObject({ status: 'needs-input', updatedAt: '2026-11-01T09:00:00.000Z' })
    expect(server.calls('v2/threads/task-1/turns')).toHaveLength(0)
  })
})

describe('taskStatus', () => {
  it('puts the thread error and activity before the latest turn', () => {
    expect(taskStatus('e', 'systemError', false, 'completed')).toBe('failed')
    expect(taskStatus('e', 'active', true, null)).toBe('needs-input')
    expect(taskStatus('e', 'active', false, 'completed')).toBe('running')
    expect(taskStatus('e', 'idle', false, null)).toBe('queued')
    expect(taskStatus('e', 'idle', false, 'inProgress')).toBe('running')
    expect(taskStatus('e', 'idle', false, 'interrupted')).toBe('cancelled')
    expect(() => taskStatus('GET x', 'idle', false, 'weird')).toThrow('GET x: unknown task turn status "weird"')
  })
})

describe('DotClient failures', () => {
  it('refreshes the token once on a 401 and retries with the new one', async () => {
    server.unauthorized = 1
    expect(await client.room(ROOM)).toMatchObject({ dotMemberId: DOT_MEMBER })
    const rs = server.calls(`messaging/rooms/${ROOM}`)
    expect(rs).toHaveLength(2)
    expect(tokens.forced).toBe(1)
    expect(rs[1]?.headers['authorization']).toBe(`Bearer ${tokens.values[1]}`)
    expect(rs[0]?.headers['authorization']).not.toBe(rs[1]?.headers['authorization'])
  })

  it('calls refused together share one fresh token', async () => {
    server.unauthorized = 3
    const answers = await Promise.all([client.room(ROOM), client.messages(ROOM, {}), client.primary()])
    expect(answers[0]).toMatchObject({ dotMemberId: DOT_MEMBER })
    expect(tokens.forced).toBe(1)
    // Each retried with the one fresh token.
    const retried = server.requests.slice(3).map((r) => r.headers['authorization'])
    expect(new Set(retried)).toEqual(new Set([`Bearer ${tokens.values.at(-1)}`]))
  })

  it('a call refused after the token was already refreshed retries with that one, asking for no other', async () => {
    server.unauthorized = 1
    await client.room(ROOM)
    expect(tokens.forced).toBe(1)
    // A call that started with the old token (held while it was out) and is refused now: the token changed since.
    const old = tokens.values[0]!
    const stale = { token: new DotToken(old), identity: identityFromToken(old) }
    let first = true
    const shared = { get: async (force?: boolean, refused?: DotToken) => (first ? ((first = false), stale) : tokens.get(force, refused)), current: () => tokens.current() }
    const c = new DotClient({ tokens: shared, version: '1', apiBase: server.apiBase })
    server.unauthorized = 1
    expect(await c.room(ROOM)).toMatchObject({ dotMemberId: DOT_MEMBER })
    expect(tokens.forced).toBe(1)
  })

  it('a body cut off midway is a DotError naming the endpoint', async () => {
    server.cut = (r) => r.path.endsWith('/messages')
    const err = await dotError(client.messages(ROOM, {}))
    expect(err.endpoint).toBe('GET messaging/rooms/{room}/messages')
    expect(err.message).toMatch(/^GET messaging\/rooms\/\{room\}\/messages: the answer was cut off/)
    expect(err.transient).toBe(true)
  })

  it('refuses ids that are not plain ids before they go into a path, asking ChatGPT nothing', async () => {
    for (const bad of ['..', '.', 'a/b', '../tbo', '']) {
      expect((await dotError(client.room(bad))).message).toMatch(/not a plain id/)
      expect((await dotError(client.messages(bad, {}))).message).toMatch(/not a plain id/)
      expect((await dotError(client.task(bad))).message).toMatch(/not a plain id/)
    }
    for (const bad of ['..', '.']) expect((await dotError(client.inspectConfirmation(ROOM, bad))).message).toMatch(/not a plain id/)
    expect(server.requests).toEqual([])
  })

  it('refuses every room and message id that would not stay one plain path segment, on every call, asking ChatGPT nothing', async () => {
    const file = { name: 'a.txt', mime: 'text/plain', bytes: new TextEncoder().encode('x') }
    for (const bad of ['..', '.', 'a/b', '../tbo', '', 'a?b', 'a#b']) {
      expect((await dotError(client.send(bad, { text: 'x', fileIds: [], requestId: 'r' }))).message).toMatch(/the room id is not a plain id/)
      expect((await dotError(client.upload(bad, file))).message).toMatch(/the room id is not a plain id/)
      expect((await dotError(client.inspectConfirmation(bad, 'm-1'))).message).toMatch(/the room id is not a plain id/)
      expect((await dotError(client.answerConfirmation(bad, 'm-1', 'fp-1', 'decline'))).message).toMatch(/the room id is not a plain id/)
    }
    for (const bad of ['..', '.', '']) {
      expect((await dotError(client.inspectConfirmation(ROOM, bad))).message).toMatch(/the message id is not a plain id/)
      expect((await dotError(client.answerConfirmation(ROOM, bad, 'fp-1', 'decline'))).message).toMatch(/the message id is not a plain id/)
    }
    expect(server.requests).toEqual([])
    // A slash in a message id is escaped, so it stays one segment of the path.
    server.answer = () => ({ status: 200, json: { status: 'applied' } })
    await client.answerConfirmation(ROOM, 'a/b', 'fp-1', 'decline')
    expect(server.requests.map((r) => r.path)).toEqual([`messaging/rooms/${ROOM}/messages/a%2Fb/elicitation/response`])
  })

  it('fails visibly when the refreshed token is refused too, without a third try', async () => {
    server.unauthorized = 5
    const err = await dotError(client.room(ROOM))
    expect(err).toMatchObject({ endpoint: 'GET messaging/rooms/{room}', status: 401 })
    expect(err.message).toBe('GET messaging/rooms/{room}: ChatGPT refused the Codex sign-in')
    expect(server.requests).toHaveLength(2)
    expect(tokens.forced).toBe(1)
  })

  it('names the endpoint for every shape it does not recognise', async () => {
    server.answer = () => ({ status: 200, json: { unexpected: true } })
    expect((await dotError(client.primary())).message).toBe("GET tbo/primary: ChatGPT's answer has no selection")
    expect((await dotError(client.room(ROOM))).message).toBe("GET messaging/rooms/{room}: ChatGPT's answer has no members")
    expect((await dotError(client.messages(ROOM, {}))).message).toBe("GET messaging/rooms/{room}/messages: ChatGPT's answer has no items")
    expect((await dotError(client.realtimeUrl())).message).toBe("GET celsius/ws/user: ChatGPT's answer has no websocket_url")
    expect((await dotError(client.task('task-1'))).message).toBe("GET v1/threads/{thread}: ChatGPT's answer has no thread with that id")
    expect((await dotError(client.inspectConfirmation(ROOM, 'm'))).message).toMatch(/^GET messaging\/rooms\/\{room\}\/messages\/\{message\}\/elicitation: /)
    expect((await dotError(client.upload(ROOM, { name: 'a', mime: 'text/plain', bytes: new Uint8Array(1) }))).message).toBe(
      "POST messaging/rooms/{room}/files: ChatGPT's answer has no file id",
    )
    server.answer = () => ({ status: 200, json: { items: [{ id: 'x' }] } })
    expect((await dotError(client.messages(ROOM, {}))).message).toBe("GET messaging/rooms/{room}/messages: ChatGPT's answer has a message with no id or created_at")
    server.answer = () => ({ status: 200, json: { selection: { thread_id: 't' } } })
    expect((await dotError(client.primary())).message).toBe("GET tbo/primary: ChatGPT's answer has a selection without messaging_room_id")
  })

  it('fails on an answer that is not JSON, an HTML challenge, a redirect, a rate limit and a server error', async () => {
    server.answer = () => ({ status: 200, text: 'hello' })
    expect((await dotError(client.room(ROOM))).message).toBe("GET messaging/rooms/{room}: ChatGPT's answer is not JSON")
    server.answer = () => ({ status: 403, text: '<html>', headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } })
    expect((await dotError(client.room(ROOM))).message).toMatch(/browser check/)
    server.answer = () => ({ status: 302, headers: { location: 'https://chatgpt.com/auth/login' } })
    const redirect = await dotError(client.room(ROOM))
    expect(redirect).toMatchObject({ status: 302 })
    expect(redirect.message).toMatch(/redirected/)
    server.answer = () => ({ status: 429, json: {}, headers: { 'retry-after': '12' } })
    expect((await dotError(client.room(ROOM))).message).toMatch(/rate limiting Orbit \(retry after 12 s\)/)
    server.answer = () => ({ status: 500, json: { error: { message: 'Something broke' } } })
    expect(await dotError(client.room(ROOM))).toMatchObject({ status: 500, message: 'GET messaging/rooms/{room}: Something broke' })
  })

  it('refuses an answer over the JSON cap', async () => {
    server.answer = () => ({ status: 200, text: `"${'x'.repeat(MAX_JSON_BYTES)}"` })
    expect((await dotError(client.room(ROOM))).message).toMatch(/larger than 4194304 bytes/)
  })

  it('fails with a timeout naming the endpoint when ChatGPT does not answer', async () => {
    const slow = new DotClient({ tokens, version: '1', apiBase: server.apiBase, timeoutMs: 50 })
    server.hang = (r) => r.path === 'tbo/primary'
    expect((await dotError(slow.primary())).message).toBe('GET tbo/primary: no answer within 0.05 s')
  })
})

describe('DotClient bound to the account its dot was found for', () => {
  const OWNER = { accountId: ACCOUNT, userId: 'user-owner-1' }
  /** Codex is signed in as someone else from the next token read on. */
  const signInAs = (account: string, user: string) => {
    tokens.account = account
    tokens.user = user
  }

  it('presents the expected account on every call', async () => {
    const bound = client.boundTo(OWNER)
    await bound.room(ROOM)
    await bound.task('task-1')
    for (const r of server.requests) {
      expect(r.headers['chatgpt-account-id']).toBe(ACCOUNT)
      expect(r.headers['x-openai-expected-account-id']).toBe(ACCOUNT)
    }
    expect(server.requests).toHaveLength(3)
  })

  it('refuses to send with a token for another account or another person, asking ChatGPT nothing', async () => {
    const bound = client.boundTo(OWNER)
    await bound.room(ROOM)
    const before = server.requests.length
    // Another call already read a token for the account Codex is signed in to now.
    signInAs('acct-other', 'user-other')
    await tokens.get(true)
    const err = await dotError(bound.send(ROOM, { text: 'Hi', fileIds: [], requestId: 'r-1' }))
    expect(err).toBeInstanceOf(DotAccountChangedError)
    expect(err.endpoint).toBe('POST messaging/rooms/{room}/messages')
    // The same account with another person signed in is someone else too.
    signInAs(ACCOUNT, 'user-colleague')
    await tokens.get(true)
    expect(await dotError(bound.upload(ROOM, { name: 'a', mime: 'text/plain', bytes: new Uint8Array(1) }))).toBeInstanceOf(DotAccountChangedError)
    expect(await dotError(bound.answerConfirmation(ROOM, 'm-1', 'fp-1', 'decline'))).toBeInstanceOf(DotAccountChangedError)
    expect(server.requests).toHaveLength(before)
    // The unbound client follows whoever is signed in, as before.
    await client.primary()
    expect(server.requests).toHaveLength(before + 1)
  })

  it('fails a call refused with 401 whose fresh token is for another account, rather than replaying it as them', async () => {
    const bound = client.boundTo(OWNER)
    await bound.room(ROOM)
    signInAs('acct-other', 'user-other')
    server.unauthorized = 1
    const err = await dotError(bound.send(ROOM, { text: 'Hi', fileIds: [], requestId: 'r-2' }))
    expect(err).toBeInstanceOf(DotAccountChangedError)
    // Only the refused post reached ChatGPT, with the owner's token; it was not sent again.
    const posts = server.calls(`messaging/rooms/${ROOM}/messages`).filter((r) => r.method === 'POST')
    expect(posts).toHaveLength(1)
    expect(posts[0]!.headers['authorization']).toBe(`Bearer ${tokens.values[0]}`)
    expect(tokens.forced).toBe(1)
  })

  it('fails every call that shared a refresh landing on another account, replaying none', async () => {
    const bound = client.boundTo(OWNER)
    await bound.room(ROOM)
    const before = server.requests.length
    signInAs('acct-other', 'user-other')
    server.unauthorized = 2
    const errs = await Promise.all([dotError(bound.messages(ROOM, {})), dotError(bound.send(ROOM, { text: 'Hi', fileIds: [], requestId: 'r-3' }))])
    for (const err of errs) expect(err).toBeInstanceOf(DotAccountChangedError)
    expect(tokens.forced).toBe(1)
    expect(server.requests).toHaveLength(before + 2)
  })

  it('a token read that fails because Codex switched accounts fails the call, sending nothing again', async () => {
    let reads = 0
    const owner = await tokens.get()
    const switching = {
      get: async (force?: boolean) => {
        reads++
        if (force) throw new DotError('Codex sign-in', 'Codex is now signed in to a different ChatGPT account')
        return owner
      },
      current: async () => owner.identity,
    }
    const bound = new DotClient({ tokens: switching, version: '1', apiBase: server.apiBase }).boundTo(OWNER)
    server.unauthorized = 1
    expect((await dotError(bound.send(ROOM, { text: 'Hi', fileIds: [], requestId: 'r-4' }))).message).toMatch(/different ChatGPT account/)
    // The kept token, then the forced read after the 401, which failed.
    expect(reads).toBe(2)
    expect(server.requests).toHaveLength(1)
  })
})

describe('DotClient bound to a connection that ended', () => {
  const OWNER = { accountId: ACCOUNT, userId: 'user-owner-1' }

  /** Token reads, those `hold` picks held until the test lets each go. */
  const heldTokens = (hold: (force: boolean) => boolean = () => true) => {
    const gates: { force: boolean; go: ReturnType<typeof deferred<void>> }[] = []
    return {
      gates,
      get: async (force = false, stale?: DotToken) => {
        if (hold(force)) {
          const go = deferred()
          gates.push({ force, go })
          await go.promise
        }
        return tokens.get(force, stale)
      },
      current: () => tokens.current(),
    }
  }

  it('sends nothing once its connection was stopped, every call failing before it reaches ChatGPT', async () => {
    const connection = new AbortController()
    const bound = client.boundTo(OWNER, connection.signal)
    await bound.room(ROOM)
    const before = server.requests.length
    connection.abort()
    for (const call of [
      bound.send(ROOM, { text: 'Hi', fileIds: [], requestId: 'r-1' }),
      bound.upload(ROOM, { name: 'a', mime: 'text/plain', bytes: new Uint8Array(1) }),
      bound.inspectConfirmation(ROOM, 'm-1'),
      bound.answerConfirmation(ROOM, 'm-1', 'fp-1', 'accept', {}),
      bound.messages(ROOM, {}),
    ]) {
      expect((await dotError(call)).message).toMatch(/connection ended/)
    }
    expect(server.requests).toHaveLength(before)
    // The client it was bound from, and another bound from it, still call.
    await client.primary()
    await client.boundTo(OWNER, new AbortController().signal).room(ROOM)
    expect(server.requests).toHaveLength(before + 2)
  })

  it('sends nothing of a call that waited for its credentials while the connection was stopped', async () => {
    const held = heldTokens()
    const connection = new AbortController()
    const bound = new DotClient({ tokens: held, version: '1', apiBase: server.apiBase }).boundTo(OWNER, connection.signal)
    const sending = dotError(bound.send(ROOM, { text: 'Hi', fileIds: [], requestId: 'r-2' }))
    await waitUntil(() => expect(held.gates).toHaveLength(1))
    connection.abort()
    held.gates[0]!.go.resolve()
    expect((await sending).message).toMatch(/connection ended/)
    expect(server.requests).toHaveLength(0)
  })

  it('does not retry a call refused with 401 once the connection was stopped while the fresh token was read', async () => {
    // Only the forced read (the refresh after the 401) is held.
    const held = heldTokens((force) => force)
    const connection = new AbortController()
    const bound = new DotClient({ tokens: held, version: '1', apiBase: server.apiBase }).boundTo(OWNER, connection.signal)
    server.unauthorized = 1
    const inspecting = dotError(bound.inspectConfirmation(ROOM, 'm-1'))
    await waitUntil(() => expect(held.gates).toHaveLength(1))
    connection.abort()
    held.gates[0]!.go.resolve()
    expect((await inspecting).message).toMatch(/connection ended/)
    expect(server.requests).toHaveLength(1)
  })
})
