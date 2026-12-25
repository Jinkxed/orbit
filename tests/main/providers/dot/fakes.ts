/**
 * Stand-ins for ChatGPT's dot endpoints: a local HTTP server (127.0.0.1, a random port) answering with the shapes the
 * real account gave on 2026-12-07, scrubbed (every id, name and text here is made up), and a local websocket server for
 * the realtime socket. Tests never reach chatgpt.com.
 */
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import type { DotCredentials, DotIdentity, DotTokens } from '../../../../src/main/providers/dot/auth'
import { DotToken, identityFromToken } from '../../../../src/main/providers/dot/auth'

export const ROOM = 'room-test-1'
export const DOT_MEMBER = 'member-dot-1'
export const OWNER_MEMBER = 'user-owner-1__acct-test-1'
export const ACCOUNT = 'acct-test-1'

/** An unsigned JWT with ChatGPT's routing claims; `auth` replaces the auth claim (null drops it). */
export function fakeJwt(over: { exp?: number | null; auth?: Record<string, unknown> | null } = {}): string {
  const auth = over.auth === undefined ? { chatgpt_account_id: ACCOUNT, chatgpt_account_user_id: OWNER_MEMBER, chatgpt_user_id: 'user-owner-1' } : over.auth
  const payload: Record<string, unknown> = {}
  const exp = over.exp === undefined ? Math.floor(Date.now() / 1000) + 3600 : over.exp
  if (exp !== null) payload['exp'] = exp
  if (auth !== null) payload['https://api.openai.com/auth'] = auth
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`
}

/**
 * Tokens for the client, as DotTokenSource keeps them: one token until a forced read mints another (each differs, so a
 * test can tell which a request carried), counting mints and forced reads; a forced read for a refused token that was
 * replaced since answers the replacement, minting none. `account` and `user` are who Codex is signed in as now:
 * current() reads them, as the sign-in check does.
 */
export function fakeTokens(): DotTokens & { reads: number; forced: number; values: string[]; account: string; user: string } {
  let cached: DotCredentials | null = null
  const mint = (): DotCredentials => {
    t.reads++
    const raw = fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 + t.reads, auth: { chatgpt_account_id: t.account, chatgpt_account_user_id: `${t.user}__${t.account}`, chatgpt_user_id: t.user } })
    t.values.push(raw)
    return { token: new DotToken(raw), identity: identityFromToken(raw) }
  }
  const t = {
    reads: 0,
    forced: 0,
    values: [] as string[],
    account: ACCOUNT,
    user: 'user-owner-1',
    async get(force = false, stale?: DotToken): Promise<DotCredentials> {
      if (force && !(cached && stale && cached.token !== stale)) {
        t.forced++
        cached = mint()
      }
      return (cached ??= mint())
    },
    async current(): Promise<DotIdentity> {
      if (!cached || cached.identity.accountId !== t.account || cached.identity.userId !== t.user) cached = mint()
      return cached.identity
    },
  }
  return t
}

/** A room message as ChatGPT gives it. */
export function rawMessage(i: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const at = new Date(Date.UTC(2026, 10, 1, 9, 0, 0) + i * 60_000).toISOString().replace('Z', '123Z')
  return {
    id: `m-${String(i).padStart(4, '0')}`,
    created_at: at,
    updated_at: at,
    role: 'user',
    account_user_id: i % 2 ? DOT_MEMBER : OWNER_MEMBER,
    content: { text: `message ${i}`, attachments: [] },
    message_metadata: { turn_trigger: i % 2 ? 'reply' : null },
    reactions: {},
    reply_to: null,
    deleted_at: null,
    request_id: i % 2 ? null : `req-${i}`,
    preview: `message ${i}`,
    ...over,
  }
}

export const rawPrimary = () => ({
  selection: { thread_id: 'thread-root-1', aeon_id: 'aeon-1', messaging_room_id: ROOM, available: true, generation: 'gen-1', selected_at: '2026-11-01T09:00:00Z' },
  profile: {
    id: 'aeon-1',
    display_name: 'Pip',
    avatar_url: 'https://files.example/avatar.png',
    color: 'blue',
    status: 'active',
    is_paused: false,
    is_admin_paused: false,
    messaging_room_id: ROOM,
  },
})

export const rawRoom = () => ({
  id: ROOM,
  name: 'Pip',
  type: 'DM',
  aeon_id: 'aeon-1',
  members: [
    { role: 'member', account_user_id: OWNER_MEMBER, name: 'Owner', username: 'owner' },
    { role: 'member', account_user_id: DOT_MEMBER, aeon_id: 'aeon-1', name: 'Pip', username: 'pip' },
  ],
  latest_messages: null,
})

export const rawElicitation = () => ({
  elicitation: {
    request_id: 'elicit-1',
    thread_id: 'task-thread-1',
    turn_id: 'turn-1',
    status: 'pending',
    params: {
      threadId: 'task-thread-1',
      turnId: 'turn-1',
      serverName: 'mail',
      mode: 'form',
      message: 'Send the draft to Sam?',
      requestedSchema: { type: 'object', properties: { confirmed: { type: 'boolean', title: 'Send' } }, required: ['confirmed'] },
      _meta: { reason: 'sending email', 'openai/confirmation': { version: 1, field: 'confirmed', presentation: { title: 'Send email', fields: [{ label: 'To', value: 'sam@example.com' }] } } },
    },
  },
  request_fingerprint: 'fp-1',
  can_respond: true,
  runtime_status: 'pending',
})

export interface Recorded {
  method: string
  path: string
  query: URLSearchParams
  headers: IncomingHttpHeaders
  body: Buffer
  /** Which server answered: the API's or the task backend's. */
  host: 'api' | 'tasks'
}

/** What a test answers instead of the default route: status, JSON body (or raw text) and headers. */
export interface Answer {
  status: number
  json?: unknown
  text?: string
  headers?: Record<string, string>
}

const send = (res: ServerResponse, a: Answer) => {
  const body = a.text ?? (a.json === undefined ? '' : JSON.stringify(a.json))
  res.writeHead(a.status, { 'content-type': a.text !== undefined ? 'text/plain' : 'application/json', ...a.headers })
  res.end(body)
}

/** The fake ChatGPT: the API on one port, the task backend on another (so its host differs, as in production). */
export class FakeChatgpt {
  requests: Recorded[] = []
  /** The room's messages, oldest first. */
  messages: Record<string, unknown>[] = []
  primary: unknown = rawPrimary()
  /** Answers 401 to this many requests before answering normally. */
  unauthorized = 0
  /** Answers instead of the default route when it returns one. */
  answer: ((r: Recorded) => Answer | undefined) | null = null
  /** Never answers a request it is true for (until close). */
  hang: ((r: Recorded) => boolean) | null = null
  apiBase = ''
  tasksBase = ''
  wsUrl = ''
  /** Whether the websocket server takes connections; when false it refuses the upgrade. */
  accepting = true
  /** Whether a subscribe is confirmed. */
  confirmSubscribe = true
  /** Pings the sockets sent. */
  pings = 0
  /** Whether a ping gets its pong. */
  answerPings = true
  /** Answers a request it is true for with a 200 whose body is cut off midway (the connection reset). */
  cut: ((r: Recorded) => boolean) | null = null
  /** Frames each socket sent, in order. */
  received: string[] = []
  sockets = new Set<WebSocket>()
  private servers: Server[] = []
  private wss = new WebSocketServer({ noServer: true, autoPong: false })

  static async start(): Promise<FakeChatgpt> {
    const f = new FakeChatgpt()
    const api = await f.listen('api')
    const tasks = await f.listen('tasks')
    f.apiBase = `http://127.0.0.1:${api}/backend-api/`
    f.tasksBase = `http://127.0.0.1:${tasks}/`
    f.wsUrl = `ws://127.0.0.1:${api}/ws/user`
    return f
  }

  /** Requests to one path (the part after the base), in order. */
  calls(path: string): Recorded[] {
    return this.requests.filter((r) => r.path === path)
  }

  /** Sends a frame to every open socket. */
  push(frame: unknown): void {
    for (const s of this.sockets) s.send(JSON.stringify(frame))
  }

  /** Closes every open socket from the server's side. */
  dropSockets(): void {
    for (const s of this.sockets) s.terminate()
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.terminate()
    this.wss.close()
    await Promise.all(
      this.servers.map(
        (s) =>
          new Promise<void>((r) => {
            s.closeAllConnections()
            s.close(() => r())
          }),
      ),
    )
  }

  private listen(host: 'api' | 'tasks'): Promise<number> {
    const server = createServer((req, res) => void this.handle(host, req, res))
    server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      if (!this.accepting) {
        // This rejected upgrade stays a raw socket. The client can reset it after reading the 503.
        socket.once('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'ECONNRESET') throw err
        })
        socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n')
        return
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws)
        ws.on('message', (d) => {
          const frame = d.toString()
          this.received.push(frame)
          // ChatGPT confirms the subscription with a reply to the subscribe command (id 2).
          const commands = JSON.parse(frame) as { id: number; command: { type: string; topic_id?: string } }[]
          const subscribe = commands.find((c) => c.command.type === 'subscribe')
          if (subscribe && this.confirmSubscribe) ws.send(JSON.stringify([{ id: subscribe.id, reply: { type: 'subscribe', topic_id: subscribe.command.topic_id } }]))
        })
        ws.on('ping', (data) => {
          this.pings++
          if (this.answerPings) ws.pong(data)
        })
        ws.on('close', () => this.sockets.delete(ws))
      })
    })
    this.servers.push(server)
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
  }

  private async handle(host: 'api' | 'tasks', req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const url = new URL(req.url ?? '/', 'http://x')
    const path = host === 'api' ? url.pathname.replace(/^\/backend-api\//, '') : url.pathname.slice(1)
    const r: Recorded = { method: req.method ?? '', path, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks), host }
    this.requests.push(r)
    if (this.unauthorized > 0) {
      this.unauthorized--
      return send(res, { status: 401, json: { detail: 'Unauthorized' } })
    }
    if (this.hang?.(r)) return
    if (this.cut?.(r)) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' })
      res.write('{"items": [')
      setImmediate(() => res.socket?.destroy())
      return
    }
    const custom = this.answer?.(r)
    if (custom) return send(res, custom)
    send(res, this.route(r))
  }

  private route(r: Recorded): Answer {
    const roomPath = `messaging/rooms/${ROOM}`
    if (r.method === 'GET' && r.path === 'tbo/primary') return this.primary === 404 ? { status: 404, json: { detail: 'Not Found' } } : { status: 200, json: this.primary }
    if (r.method === 'GET' && r.path === roomPath) return { status: 200, json: rawRoom() }
    if (r.method === 'GET' && r.path === `${roomPath}/messages`) return { status: 200, json: { items: this.page(r.query), next_cursor: null, prev_cursor: null } }
    if (r.method === 'POST' && r.path === `${roomPath}/messages`) {
      const body = JSON.parse(r.body.toString()) as { content: { text: string }; request_id: string }
      const m = rawMessage(this.messages.length, { account_user_id: OWNER_MEMBER, content: body.content, request_id: body.request_id })
      this.messages.push(m)
      return { status: 200, json: m }
    }
    if (r.method === 'POST' && r.path === `${roomPath}/files`) return { status: 200, json: { id: 'file-up-1', name: 'x' } }
    if (r.method === 'GET' && /\/elicitation$/.test(r.path)) return { status: 200, json: rawElicitation() }
    if (r.method === 'POST' && /\/elicitation\/response$/.test(r.path)) return { status: 200, json: { status: 'applied' } }
    if (r.method === 'GET' && r.path === 'celsius/ws/user') return { status: 200, json: { websocket_url: this.wsUrl } }
    if (r.method === 'GET' && r.path === 'v1/threads/task-1')
      return { status: 200, json: { thread: { id: 'task-1', name: ' Draft the memo ', status: { type: 'idle', activeFlags: [] }, updatedAt: 1764579600 } } }
    if (r.method === 'GET' && r.path === 'v2/threads/task-1/turns') return { status: 200, json: { data: [{ id: 'turn-1', status: 'completed' }] } }
    return { status: 404, json: { detail: 'No route' } }
  }

  /** ChatGPT's paging: the newest page, or `limit` before, after, or around a message id; oldest first. */
  private page(q: URLSearchParams): Record<string, unknown>[] {
    const limit = Math.min(Number(q.get('limit') ?? 32), 32)
    const all = this.messages
    const at = (id: string | null) => all.findIndex((m) => m['id'] === id)
    if (q.get('before')) {
      const i = at(q.get('before'))
      return all.slice(Math.max(0, i - limit), Math.max(0, i))
    }
    if (q.get('after')) return all.slice(at(q.get('after')) + 1, at(q.get('after')) + 1 + limit)
    if (q.get('around')) {
      const i = at(q.get('around'))
      return all.slice(Math.max(0, i - limit / 2), i + limit / 2)
    }
    return all.slice(Math.max(0, all.length - limit))
  }
}
