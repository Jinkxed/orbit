/**
 * DotApi over ChatGPT's private backend (spec: docs/superpowers/specs/2026-12-07-dot-bridge-design.md, Endpoints;
 * paths and shapes probed against a real account on 2026-12-07). Every call carries Codex's ChatGPT sign-in (auth.ts)
 * and an honest user agent, waits at most 30 s, follows no redirect and reads at most 4 MB of JSON. A refused sign-in
 * (401) is retried once with a fresh token (the token source shares one between calls refused together), except a
 * confirmation's answer, which is never sent twice. A client bound to an account (boundTo, one per dot connection) sends
 * nothing with a token for anyone else, the retry after a 401 included: the call fails (DotAccountChangedError) rather
 * than being made as them. A client bound to a connection (boundTo's signal) sends nothing once that connection ended:
 * each request checks it just before it goes, so a call that waited for its credentials, a refresh or its retry fails
 * (DotConnectionEndedError) rather than reaching the old room. The signal is never passed to fetch: a post aborted in
 * flight would leave unknown whether it posted. Each endpoint's name is its method and path ("GET
 * messaging/rooms/{room}"), which its URL is built from. Every failure, and every answer Orbit cannot read, rejects
 * with a DotError naming the endpoint.
 */
import { cleanFileName } from '../../../shared/attachments'
import { DOT_DEFAULT_NAME } from '../../../shared/dot'
import { errorMessage } from '../../../shared/errors'
import { isRecord, trimmedText } from '../../../shared/guards'
import { nonEmpty } from '../../outside/sources/util'
import { type DotAccount, DotAccountChangedError, type DotCredentials, type DotTokens, sameIdentity } from './auth'
import {
  type DotApi,
  type DotAttachment,
  type DotConfirmationState,
  DotError,
  type DotMessage,
  type DotPageQuery,
  type DotPrimary,
  type DotRoom,
  type DotSend,
  type DotTask,
  type DotUpload,
  PLAIN_ID,
} from './types'

export const CHATGPT_API_BASE = 'https://chatgpt.com/backend-api/'
export const CODEX_TASKS_BASE = 'https://codex-cloud-backend.chatgpt.com/'

/** The longest any call waits. */
export const DOT_TIMEOUT_MS = 30_000
/** The most JSON any answer may carry. */
export const MAX_JSON_BYTES = 4 * 1024 * 1024
/** The largest file Orbit uploads to the room. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
/** The most messages a page holds (ChatGPT's cap). */
export const MAX_PAGE = 32
/** The longest error detail a message keeps from ChatGPT's answer. */
const DETAIL_MAX = 120

export interface DotClientOptions {
  tokens: DotTokens
  /** Orbit's version (app.getVersion()), for the `Orbit/<version>` user agent. */
  version: string
  fetch?: typeof fetch
  /** Ends in `/`. */
  apiBase?: string
  /** Ends in `/`. */
  tasksBase?: string
  timeoutMs?: number
  /** Minutes to add to local time for UTC (Date#getTimezoneOffset), as ChatGPT's apps send it. */
  timezoneOffsetMin?: () => number
}

type Body = { json: unknown } | { form: FormData }

interface Call {
  /** What a failure names ("GET tbo/primary"): the call's method and path. */
  endpoint: string
  url: URL
  body?: Body
  /** Retry once with a fresh token after a 401: every call but a confirmation's answer. */
  retry401: boolean
  /** A 404 whose detail is "Not Found" answers NOT_FOUND (an account with no dot) rather than failing. */
  notFoundIsNull?: boolean
}

/** A call of a bound client whose connection ended (its signal aborted): nothing was sent. */
export class DotConnectionEndedError extends DotError {
  constructor(endpoint: string) {
    super(endpoint, "the dot's connection ended before this was sent, so nothing was sent")
    this.name = 'DotConnectionEndedError'
  }
}

/** What a call with `notFoundIsNull` answers for ChatGPT's plain 404. */
const NOT_FOUND = Symbol('not found')

/** The value at `key` as a non-empty string, or null. */
const str = (o: Record<string, unknown>, key: string): string | null => nonEmpty(o[key])

/** `{[key]: value}` when there is a value, else nothing: an optional field to spread in. */
const opt = <K extends string>(key: K, value: string | null): Partial<Record<K, string>> => (value ? ({ [key]: value } as Record<K, string>) : {})

/** A short detail from an error answer's JSON (`detail`, `detail.message` or `error.message`). */
function errorDetail(value: unknown): string | null {
  if (!isRecord(value)) return null
  const detail = value['detail']
  const error = value['error']
  const text = typeof detail === 'string' ? detail : isRecord(detail) ? detail['message'] : isRecord(error) ? error['message'] : null
  return typeof text === 'string' && text ? text.slice(0, DETAIL_MAX) : null
}

/** Throws unless `id` is a plain id (PLAIN_ID, as the mirror's room ids), before it goes into a path. */
function plainId(endpoint: string, what: string, id: string): void {
  if (!PLAIN_ID.test(id)) throw new DotError(endpoint, `the ${what} id is not a plain id`)
}

/** Whether a fetch or a body read failed for its timeout (or an abort). */
const isTimeout = (err: unknown): boolean => err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')

/** Reads at most `limit` bytes of a body, failing past it without reading on. */
async function readLimited(response: Response, limit: number, endpoint: string): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (declared > limit) throw new DotError(endpoint, `the answer is larger than ${limit} bytes`, response.status)
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new DotError(endpoint, `the answer is larger than ${limit} bytes`, response.status)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** A task's status from its thread's state and its latest turn's, the thread's error and activity first. */
export function taskStatus(endpoint: string, type: string, activeFlags: boolean, latestTurn: string | null): DotTask['status'] {
  if (type === 'systemError') return 'failed'
  if (type === 'active') return activeFlags ? 'needs-input' : 'running'
  if (latestTurn === null) return 'queued'
  const byTurn: Record<string, DotTask['status']> = {
    inProgress: 'running',
    needsInput: 'needs-input',
    completed: 'done',
    failed: 'failed',
    interrupted: 'cancelled',
  }
  const status = byTurn[latestTurn]
  if (!status) throw new DotError(endpoint, `unknown task turn status "${latestTurn.slice(0, 40)}"`)
  return status
}

/** An ISO time from a string or a Unix time (seconds, or ms when that large), or null. */
function isoTime(v: unknown): string | null {
  const ms = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/**
 * The confirmation's Approve content, when a yes or no answers it faithfully: an empty form ({}), or a form whose one
 * required field is the yes/no ChatGPT names as the confirmation's (`{field: true}`). Anything richer has none.
 */
function acceptContentOf(params: Record<string, unknown>, message: string): Record<string, unknown> | undefined {
  if (!message) return undefined
  const mode = params['mode']
  if (mode !== undefined && mode !== null && mode !== '' && mode !== 'form') return undefined
  const meta = params['_meta']
  if (isRecord(meta) && Object.keys(meta).some((k) => k !== 'reason' && k !== 'openai/confirmation')) return undefined
  const schema = params['requestedSchema']
  if (!isRecord(schema) || schema['type'] !== 'object' || !isRecord(schema['properties'])) return undefined
  const properties = schema['properties']
  const required = Array.isArray(schema['required']) ? schema['required'].filter((r): r is string => typeof r === 'string') : []
  if (Object.keys(properties).length === 0 && required.length === 0) return {}
  const confirmation = isRecord(meta) ? meta['openai/confirmation'] : undefined
  if (!isRecord(confirmation) || confirmation['version'] !== 1) return undefined
  const field = confirmation['field']
  if (typeof field !== 'string' || Object.keys(properties).length !== 1 || required.length !== 1 || required[0] !== field) return undefined
  const property = properties[field]
  if (!isRecord(property) || property['type'] !== 'boolean') return undefined
  if (Object.keys(property).some((k) => !['type', 'title', 'description', 'default'].includes(k))) return undefined
  return { [field]: true }
}

export class DotClient implements DotApi {
  private readonly fetch: typeof fetch
  private readonly apiBase: URL
  private readonly tasksBase: URL
  private readonly userAgent: string
  private readonly timeoutMs: number
  private readonly timezoneOffsetMin: () => number
  /** The account every call must be made as (boundTo); null: whoever Codex is signed in as. */
  private account: DotAccount | null = null
  /** The connection it is bound to (boundTo): once that ends, it sends nothing more. */
  private signal: AbortSignal | undefined

  constructor(private readonly options: DotClientOptions) {
    this.fetch = options.fetch ?? globalThis.fetch
    this.apiBase = new URL(options.apiBase ?? CHATGPT_API_BASE)
    this.tasksBase = new URL(options.tasksBase ?? CODEX_TASKS_BASE)
    this.userAgent = `Orbit/${options.version}`
    this.timeoutMs = options.timeoutMs ?? DOT_TIMEOUT_MS
    this.timezoneOffsetMin = options.timezoneOffsetMin ?? (() => new Date().getTimezoneOffset())
  }

  /**
   * This client for one dot connection: every call presents `account` and is sent only with a token for that account and
   * person. A token for anyone else (Codex signed in to someone else meanwhile, met first or by the refresh after a 401)
   * fails the call with DotAccountChangedError before anything is sent. Given a connection's `signal`, once it aborts
   * every request not yet sent fails (DotConnectionEndedError), retries and waiting ones included. Shares this client's
   * token source.
   */
  boundTo(account: DotAccount, signal?: AbortSignal): DotClient {
    const bound = new DotClient(this.options)
    bound.account = { accountId: account.accountId, ...(account.userId !== undefined ? { userId: account.userId } : {}) }
    bound.signal = signal
    return bound
  }

  async primary(): Promise<DotPrimary | null> {
    const endpoint = 'GET tbo/primary'
    const value = await this.call({ endpoint, url: this.url(endpoint), retry401: true, notFoundIsNull: true })
    if (value === NOT_FOUND) return null
    if (!isRecord(value) || !('selection' in value)) throw this.shape(endpoint, 'has no selection')
    const selection = value['selection']
    if (selection === null || selection === undefined) return null
    if (!isRecord(selection)) throw this.shape(endpoint, 'has a selection that is not an object')
    if (selection['available'] === false) return null
    const roomId = str(selection, 'messaging_room_id')
    if (!roomId) throw this.shape(endpoint, 'has a selection without messaging_room_id')
    const profile = isRecord(value['profile']) ? value['profile'] : {}
    return { roomId, name: trimmedText(profile['display_name']) ?? DOT_DEFAULT_NAME, ...opt('color', str(profile, 'color')) }
  }

  async room(roomId: string): Promise<DotRoom> {
    const endpoint = 'GET messaging/rooms/{room}'
    plainId(endpoint, 'room', roomId)
    const value = await this.call({ endpoint, url: this.url(endpoint, { room: roomId }), retry401: true })
    if (!isRecord(value) || !Array.isArray(value['members'])) throw this.shape(endpoint, 'has no members')
    const members = value['members'].filter(isRecord)
    const roomAeon = str(value, 'aeon_id')
    // The dot is the member with an aeon id: the room's own when it names one.
    const dot = members.find((m) => str(m, 'account_user_id') && str(m, 'aeon_id') && (!roomAeon || m['aeon_id'] === roomAeon))
    const dotMemberId = dot ? str(dot, 'account_user_id') : null
    if (!dotMemberId) throw this.shape(endpoint, 'has no member that is the dot')
    const owner = members.find((m) => m !== dot && str(m, 'account_user_id') && !str(m, 'aeon_id'))
    return { id: roomId, dotMemberId, ...opt('ownerMemberId', owner ? str(owner, 'account_user_id') : null) }
  }

  async messages(roomId: string, q: DotPageQuery): Promise<DotMessage[]> {
    const endpoint = 'GET messaging/rooms/{room}/messages'
    plainId(endpoint, 'room', roomId)
    const url = this.url(endpoint, { room: roomId })
    url.searchParams.set('limit', String(Math.min(Math.max(q.limit ?? MAX_PAGE, 1), MAX_PAGE)))
    for (const key of ['before', 'after', 'around'] as const) if (q[key]) url.searchParams.set(key, q[key])
    const value = await this.call({ endpoint, url, retry401: true })
    if (!isRecord(value) || !Array.isArray(value['items'])) throw this.shape(endpoint, 'has no items')
    return value['items'].map((m) => this.message(endpoint, m))
  }

  async send(roomId: string, message: DotSend): Promise<DotMessage> {
    const endpoint = 'POST messaging/rooms/{room}/messages'
    plainId(endpoint, 'room', roomId)
    const content: Record<string, unknown> = { text: message.text }
    if (message.fileIds.length) content['attachments'] = message.fileIds.map((file_id) => ({ type: 'file', file_id }))
    const json = {
      content,
      request_id: message.requestId,
      idempotency_token: message.requestId,
      timezone_offset_min: this.timezoneOffsetMin(),
    }
    const value = await this.call({ endpoint, url: this.url(endpoint, { room: roomId }), body: { json }, retry401: true })
    const sent = this.message(endpoint, value)
    // A message that does not echo Orbit's id may not be the one Orbit sent: whether it posted is unknown.
    if (sent.requestId !== message.requestId) throw this.shape(endpoint, 'did not echo the request id, so whether it posted is unknown')
    return sent
  }

  async upload(roomId: string, file: DotUpload): Promise<{ fileId: string }> {
    const endpoint = 'POST messaging/rooms/{room}/files'
    plainId(endpoint, 'room', roomId)
    if (file.bytes.byteLength > MAX_UPLOAD_BYTES) throw new DotError(endpoint, `${cleanFileName(file.name)} is larger than 20 MiB`)
    const mime = file.mime.split(';')[0]?.trim() || 'application/octet-stream'
    const form = new FormData()
    form.append('file', new Blob([file.bytes], { type: mime }), cleanFileName(file.name))
    const value = await this.call({ endpoint, url: this.url(endpoint, { room: roomId }), body: { form }, retry401: true })
    const fileId = isRecord(value) ? (str(value, 'id') ?? str(value, 'file_id')) : null
    if (!fileId) throw this.shape(endpoint, 'has no file id')
    return { fileId }
  }

  async inspectConfirmation(roomId: string, messageId: string): Promise<DotConfirmationState> {
    const endpoint = 'GET messaging/rooms/{room}/messages/{message}/elicitation'
    plainId(endpoint, 'room', roomId)
    const url = this.url(endpoint, { room: roomId, message: messageId })
    url.searchParams.set('inspect', 'true')
    const value = await this.call({ endpoint, url, retry401: true })
    if (!isRecord(value)) throw this.shape(endpoint, 'is not an object')
    const fingerprint = str(value, 'request_fingerprint')
    if (!fingerprint || !isRecord(value['elicitation'])) throw this.shape(endpoint, 'has no elicitation or request_fingerprint')
    const params = isRecord(value['elicitation']['params']) ? value['elicitation']['params'] : {}
    const meta = isRecord(params['_meta']) ? params['_meta'] : {}
    const confirmation = isRecord(meta['openai/confirmation']) ? meta['openai/confirmation'] : {}
    const presentation = isRecord(confirmation['presentation']) ? confirmation['presentation'] : {}
    const message = trimmedText(params['message']) ?? ''
    const title = trimmedText(presentation['title'])
    const details = (Array.isArray(presentation['fields']) ? presentation['fields'] : [])
      .filter(isRecord)
      .flatMap((f) => (typeof f['label'] === 'string' && typeof f['value'] === 'string' ? [{ label: f['label'], value: f['value'] }] : []))
    const acceptContent = acceptContentOf(params, message)
    return {
      fingerprint,
      canRespond: value['can_respond'] === true,
      ...(title ? { title } : {}),
      message,
      details,
      ...(acceptContent ? { acceptContent } : {}),
    }
  }

  async answerConfirmation(roomId: string, messageId: string, fingerprint: string, decision: 'accept' | 'decline', acceptContent?: unknown): Promise<void> {
    const endpoint = 'POST messaging/rooms/{room}/messages/{message}/elicitation/response'
    plainId(endpoint, 'room', roomId)
    const url = this.url(endpoint, { room: roomId, message: messageId })
    const result = decision === 'accept' ? { action: 'accept', content: acceptContent ?? {}, _meta: null } : { action: 'decline', content: null, _meta: null }
    const value = await this.call({ endpoint, url, body: { json: { request_fingerprint: fingerprint, result } }, retry401: false })
    const status = isRecord(value) ? str(value, 'status') : null
    if (status !== 'applied') throw new DotError(endpoint, `ChatGPT did not apply the answer (status ${status ?? 'missing'})`)
  }

  async realtimeUrl(): Promise<string> {
    const endpoint = 'GET celsius/ws/user'
    const value = await this.call({ endpoint, url: this.url(endpoint), retry401: true })
    const url = isRecord(value) ? str(value, 'websocket_url') : null
    if (!url) throw this.shape(endpoint, 'has no websocket_url')
    return url
  }

  async task(threadId: string): Promise<DotTask> {
    const endpoint = 'GET v1/threads/{thread}'
    plainId(endpoint, 'thread', threadId)
    const value = await this.call({ endpoint, url: this.url(endpoint, { thread: threadId }, this.tasksBase), retry401: true })
    const thread = isRecord(value) ? value['thread'] : null
    if (!isRecord(thread) || thread['id'] !== threadId) throw this.shape(endpoint, 'has no thread with that id')
    const status = isRecord(thread['status']) ? thread['status'] : {}
    const type = str(status, 'type')
    if (!type) throw this.shape(endpoint, 'has a thread with no status')
    const activeFlags = Array.isArray(status['activeFlags']) && status['activeFlags'].length > 0
    let latestTurn: string | null = null
    // The thread's own state settles an error or an active run; otherwise its latest turn says how it ended.
    if (type !== 'systemError' && type !== 'active') latestTurn = await this.latestTurnStatus(threadId)
    const updatedAt = isoTime(thread['updatedAt'])
    if (!updatedAt) throw this.shape(endpoint, 'has a thread with no updatedAt')
    const title = trimmedText(thread['name'])
    return { id: threadId, ...(title ? { title } : {}), status: taskStatus(endpoint, type, activeFlags, latestTurn), updatedAt }
  }

  private async latestTurnStatus(threadId: string): Promise<string | null> {
    const endpoint = 'GET v2/threads/{thread}/turns'
    const url = this.url(endpoint, { thread: threadId }, this.tasksBase)
    url.searchParams.set('limit', '1')
    url.searchParams.set('sortDirection', 'desc')
    url.searchParams.set('itemsView', 'notLoaded')
    const value = await this.call({ endpoint, url, retry401: true })
    if (!isRecord(value) || !Array.isArray(value['data'])) throw this.shape(endpoint, 'has no data')
    const turn = value['data'][0]
    if (turn === undefined) return null
    const status = isRecord(turn) ? str(turn, 'status') : null
    if (!status) throw this.shape(endpoint, 'has a turn with no status')
    return status
  }

  /** One message as the room gives it; every message's role is `user`, and its author is a room member id. */
  private message(endpoint: string, m: unknown): DotMessage {
    if (!isRecord(m)) throw this.shape(endpoint, 'has a message that is not an object')
    const id = str(m, 'id')
    const createdAt = isoTime(m['created_at'])
    if (!id || !createdAt) throw this.shape(endpoint, 'has a message with no id or created_at')
    const content = isRecord(m['content']) ? m['content'] : {}
    // A message from no member (a system note) has its text only in the preview.
    const author = str(m, 'account_user_id')
    const text = typeof content['text'] === 'string' && content['text'] ? content['text'] : author ? '' : (str(m, 'preview') ?? '')
    const attachments: DotAttachment[] = (Array.isArray(content['attachments']) ? content['attachments'] : []).filter(isRecord).map((a) => ({
      kind: str(a, 'type') ?? 'unknown',
      ...opt('name', str(a, 'name')),
      ...opt('threadId', str(a, 'thread_id')),
    }))
    const updatedAt = isoTime(m['updated_at'])
    const confirmation = content['elicitation']
    return {
      id,
      createdAt,
      ...(updatedAt ? { updatedAt } : {}),
      authorId: author ?? '',
      text,
      attachments,
      ...opt('taskId', str(m, 'task_id')),
      ...(confirmation !== undefined && confirmation !== null ? { confirmation } : {}),
      ...(m['deleted_at'] ? { deleted: true } : {}),
      ...opt('requestId', str(m, 'request_id')),
    }
  }

  private shape(endpoint: string, what: string): DotError {
    return new DotError(endpoint, `ChatGPT's answer ${what}`)
  }

  /**
   * The URL of `endpoint` ("GET messaging/rooms/{room}") under `base`: its path, each `{name}` filled with `ids[name]`
   * escaped (a slash in it stays in its segment). An id that would not stay one segment ('', '.', '..') fails the call
   * before anything is asked.
   */
  private url(endpoint: string, ids: Record<string, string> = {}, base = this.apiBase): URL {
    const path = endpoint.slice(endpoint.indexOf(' ') + 1)
    const segments = path.split('/').map((segment) => {
      const name = /^\{(\w+)\}$/.exec(segment)?.[1]
      if (name === undefined) return segment
      const id = ids[name] ?? ''
      if (id === '' || id === '.' || id === '..') throw new DotError(endpoint, `the ${name} id is not a plain id`)
      return encodeURIComponent(id)
    })
    return new URL(segments.join('/'), base)
  }

  /**
   * One call: credentials, headers, the timeout and caps; a 401 retried once with a fresh token when allowed. Each token
   * is checked against the bound account before it is sent (ours).
   */
  private async call(c: Call): Promise<unknown> {
    const used = this.ours(c, await this.options.tokens.get())
    let response = await this.request(c, used)
    if (response.status === 401 && c.retry401) {
      await response.body?.cancel()
      // A fresh token, unless the refused one was replaced meanwhile (a refresh since): then that one.
      response = await this.request(c, this.ours(c, await this.options.tokens.get(true, used.token)))
    }
    return this.read(c, response)
  }

  /** `credentials`, when they are the bound account's (or the client is bound to none); else the call fails unsent. */
  private ours(c: Call, credentials: DotCredentials): DotCredentials {
    if (this.account && !sameIdentity(this.account, credentials.identity)) throw new DotAccountChangedError(c.endpoint)
    return credentials
  }

  private async request(c: Call, { token, identity }: DotCredentials): Promise<Response> {
    // Checked here, after every wait (credentials, a refresh) and before every send, retries included.
    if (this.signal?.aborted) throw new DotConnectionEndedError(c.endpoint)
    const headers: Record<string, string> = {
      Authorization: token.authorization(),
      'ChatGPT-Account-Id': identity.accountId,
      'X-OpenAI-Expected-Account-Id': (this.account ?? identity).accountId,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
    }
    // The task backend asks which product calls it.
    if (c.url.host === this.tasksBase.host && c.url.host !== this.apiBase.host) headers['X-OpenAI-Product-Sku'] = 'unknown'
    let body: string | FormData | undefined
    if (c.body && 'json' in c.body) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(c.body.json)
    } else if (c.body) body = c.body.form
    try {
      const method = c.endpoint.slice(0, c.endpoint.indexOf(' '))
      return await this.fetch(c.url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) })
    } catch (err) {
      throw new DotError(c.endpoint, isTimeout(err) ? `no answer within ${this.timeoutMs / 1000} s` : `could not reach ChatGPT (${errorMessage(err)})`, undefined, true)
    }
  }

  /** The body as text; a read that fails partway (a timeout, a reset) is a DotError naming the endpoint. */
  private async body(endpoint: string, response: Response): Promise<string> {
    try {
      return await readLimited(response, MAX_JSON_BYTES, endpoint)
    } catch (err) {
      if (err instanceof DotError) throw err
      throw new DotError(endpoint, isTimeout(err) ? `no whole answer within ${this.timeoutMs / 1000} s` : `the answer was cut off (${errorMessage(err)})`, response.status, true)
    }
  }

  private async read(c: Call, response: Response): Promise<unknown> {
    const { endpoint } = c
    const status = response.status
    const type = response.headers.get('content-type') ?? ''
    if (status >= 300 && status < 400) {
      await response.body?.cancel()
      throw new DotError(endpoint, 'ChatGPT redirected the call, which Orbit does not follow', status)
    }
    if (response.headers.get('cf-mitigated') === 'challenge' || (status >= 400 && type.startsWith('text/html'))) {
      await response.body?.cancel()
      throw new DotError(endpoint, 'ChatGPT asked for a browser check, which Orbit cannot pass', status)
    }
    const text = await this.body(endpoint, response)
    let value: unknown = null
    let parsed = !text
    if (text) {
      try {
        value = JSON.parse(text)
        parsed = true
      } catch {
        // said below
      }
    }
    if (status === 401) throw new DotError(endpoint, 'ChatGPT refused the Codex sign-in', status)
    if (status === 429) {
      const after = response.headers.get('retry-after')
      throw new DotError(endpoint, `ChatGPT is rate limiting Orbit${after ? ` (retry after ${after.slice(0, 20)} s)` : ''}`, status)
    }
    const detail = errorDetail(value)
    if (status === 404 && c.notFoundIsNull && detail === 'Not Found') return NOT_FOUND
    if (status < 200 || status >= 300) throw new DotError(endpoint, detail ?? `HTTP ${status}`, status)
    if (!parsed) throw this.shape(endpoint, 'is not JSON')
    return value
  }
}
