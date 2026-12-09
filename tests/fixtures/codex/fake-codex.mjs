#!/usr/bin/env node
// A fake `codex` for the app-server socket tests, driven by environment variables:
//   `--version` prints `codex-cli $FAKE_CODEX_VERSION`.
//   `app-server ... --listen unix://PATH` serves JSON-RPC over WebSocket on PATH, one message per frame, like the real
//   one. FAKE_CODEX_LOADED lists loaded thread ids (comma separated); FAKE_CODEX_ACTIVE the ones with a turn running.
//   FAKE_CODEX_FAIL makes it print that text to stderr and exit before listening; FAKE_CODEX_NO_ENABLE does the same
//   only when given --enable, as a build that does not know the flag. FAKE_CODEX_SOCK_DIR makes PATH a symlink to a
//   socket in that folder, as the real server does, and takes that folder's lock, so a second server on PATH exits
//   while the first runs, as the real one does. FAKE_CODEX_DRAIN_MS keeps it serving that long after SIGTERM, as
//   a server draining its turns. FAKE_CODEX_LISTEN_DELAY_MS makes it publish its socket that long after it starts, as
//   a server slow to come up. FAKE_CODEX_LISTEN_HOLD names a file the socket waits for, as a server whose start is held
//   up (by an endpoint-security agent's queue, say) for as long as a test needs. (The launcher in
//   tests/fixtures/nodeLauncher.ts answers `--version` itself, and holds it with FAKE_CODEX_VERSION_HOLD.)
// A test starts the server detached, as Orbit starts the real one, so nothing stops it when the run that started it is
// killed mid-test or tears down without its pid. It ends itself once the test process that owns it
// (ORBIT_TEST_OWNER_PID, which tests/setup.ts sets in every worker) is gone, or the ORBIT_HOME it serves was removed. It
// looks every FAKE_CODEX_WATCH_MS (a second by default).
// A test scripts threads over its own connection, as the real server behaves (feasibility.md, "Detached runs"):
//   `fake/thread` { thread, pending?, afterResume?, readError?, resumeError? } sets a thread (`status`, `turns`), loaded
//     from then on; readError and resumeError make thread/read and thread/resume fail with that message. Each pending server request gets
//     an id from the one counter per server, and thread/resume re-sends it to the resuming connection with that id,
//     then sends the afterResume messages.
//   `fake/emit` { threadId, message } sends a message to the connections that resumed the thread; a
//     thread/status/changed goes to every connection and updates the thread.
//   `fake/redeliver` { threadId, newIds? } sends the thread's pending requests again (with new ids when asked).
//   `fake/responses` returns the responses clients sent to server requests; one to a pending request resolves it.
//   `fake/clients` { threadId } returns how many connections are subscribed to the thread (thread/unsubscribe drops one).
//   `fake/log` returns every request any connection sent but the fake/ ones, in the order they came, as { method, params }.
import { existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const env = process.env
const list = (v) => (v ? v.split(',').filter(Boolean) : [])

/** Calls `then` once the file `hold` names exists (at once without one). */
const afterHold = (hold, then) => {
  if (!hold || existsSync(hold)) return then()
  setTimeout(() => afterHold(hold, then), 20)
}

if (args[0] === '--version') {
  console.log(`codex-cli ${env.FAKE_CODEX_VERSION ?? '0.0.0'}`)
  process.exit(0)
}
if (env.FAKE_CODEX_FAIL) {
  console.error(env.FAKE_CODEX_FAIL)
  process.exit(2)
}
if (env.FAKE_CODEX_NO_ENABLE && args.includes('--enable')) {
  console.error("error: unexpected argument '--enable' found")
  process.exit(2)
}

const listen = args[args.indexOf('--listen') + 1] ?? ''
const path = listen.replace(/^unix:\/\//, '')
/** Where the socket really is: PATH, or a socket in FAKE_CODEX_SOCK_DIR that PATH links to. */
const target = env.FAKE_CODEX_SOCK_DIR ? `${env.FAKE_CODEX_SOCK_DIR}/fake-${process.pid}.sock` : path
const stopped = (pid) => {
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return err.code === 'ESRCH'
  }
}
/**
 * The real server holds one control socket per listen path, exclusively: a second server on PATH while the first runs
 * exits at once (codex-cli 0.173, checked 2026-12-04). With FAKE_CODEX_SOCK_DIR the fake does the same, by a lock file
 * in that folder naming its pid (each test's folder serves one path).
 */
const lock = env.FAKE_CODEX_SOCK_DIR ? `${env.FAKE_CODEX_SOCK_DIR}/lock` : null
if (lock) {
  const holder = existsSync(lock) ? Number(readFileSync(lock, 'utf8')) : 0
  if (holder && holder !== process.pid && !stopped(holder)) {
    console.error(`Error: app-server control socket is already in use at ${path}`)
    process.exit(1)
  }
  writeFileSync(lock, String(process.pid))
}
const releaseLock = () => {
  try {
    if (lock && Number(readFileSync(lock, 'utf8')) === process.pid) unlinkSync(lock)
  } catch {}
}
const loaded = list(env.FAKE_CODEX_LOADED)
const active = new Set(list(env.FAKE_CODEX_ACTIVE))
const removeSocket = () => {
  for (const p of new Set([path, target])) {
    try {
      unlinkSync(p)
    } catch {}
  }
}

/** A JSON-RPC error answer. */
class RpcError {
  constructor(message) {
    this.message = message
  }
}

/** Scripted threads: id -> { thread, pending: [{ id, method, params }], afterResume, clients: Set }. */
const threads = new Map()
const connections = new Set()
let nextRequestId = 0
const responses = []
const log = []
/**
 * Methods held (fake/hold): a request for one is answered only at fake/release, with the release's `result` when it
 * gives one.
 */
const held = new Map()
const send = (ws, m) => ws.send(JSON.stringify(m))
const toSubscribers = (threadId, m) => {
  for (const ws of threads.get(threadId)?.clients ?? []) send(ws, m)
}
const requestsOf = (t) => t.pending.map((r) => ({ id: r.id, method: r.method, params: r.params }))

const answer = (method, params, ws) => {
  const scripted = threads.get(params.threadId)
  switch (method) {
    case 'fake/thread': {
      const t = {
        thread: params.thread,
        afterResume: params.afterResume ?? [],
        readError: params.readError,
        resumeError: params.resumeError,
        turnError: params.turnError,
        clients: threads.get(params.thread.id)?.clients ?? new Set(),
      }
      t.pending = (params.pending ?? []).map((r) => ({ ...r, id: nextRequestId++ }))
      threads.set(params.thread.id, t)
      return { ids: t.pending.map((r) => r.id) }
    }
    case 'fake/emit': {
      const m = params.message
      if (m.method === 'thread/status/changed') {
        const t = threads.get(m.params.threadId)
        if (t) t.thread.status = m.params.status
        for (const c of connections) send(c, m)
      } else toSubscribers(params.threadId, m)
      return {}
    }
    case 'fake/redeliver': {
      const t = threads.get(params.threadId)
      if (params.newIds) for (const r of t.pending) r.id = nextRequestId++
      for (const r of requestsOf(t)) toSubscribers(params.threadId, r)
      return {}
    }
    case 'fake/responses':
      return responses
    case 'fake/clients':
      return { clients: threads.get(params.threadId)?.clients.size ?? 0 }
    case 'fake/log':
      return log
    case 'thread/unsubscribe':
      scripted?.clients.delete(ws)
      return { status: 'unsubscribed' }
    case 'thread/resume': {
      if (!scripted) return { thread: { id: params.threadId, status: { type: 'idle' }, turns: [] }, serviceTier: null }
      if (scripted.resumeError) return new RpcError(scripted.resumeError)
      scripted.clients.add(ws)
      const thread = { ...scripted.thread, turns: params.excludeTurns ? [] : scripted.thread.turns }
      // Right behind the response, as the real server re-sends a pending request "at once".
      queueMicrotask(() => {
        for (const r of requestsOf(scripted)) send(ws, r)
        for (const m of scripted.afterResume) send(ws, m)
      })
      return { thread, serviceTier: null }
    }
    case 'initialize':
      return { userAgent: `fake/${env.FAKE_CODEX_VERSION ?? '0.0.0'}`, platformFamily: 'unix', platformOs: 'macos' }
    case 'account/read':
      return { account: { type: 'chatgpt', email: 'fake@example.com', planType: 'pro' }, requiresOpenaiAuth: false }
    case 'thread/loaded/list':
      return { data: [...new Set([...loaded, ...threads.keys()])], nextCursor: null }
    case 'thread/read':
      if (scripted?.readError) return new RpcError(scripted.readError)
      if (scripted) return { thread: { ...scripted.thread, turns: params.includeTurns ? scripted.thread.turns : [] } }
      return { thread: { id: params.threadId, status: active.has(params.threadId) ? { type: 'active', activeFlags: [] } : { type: 'idle' }, turns: [] } }
    case 'thread/turns/list':
    case 'thread/items/list': {
      // A page by `limit` from the offset `cursor` names, as the real server pages a history (adapter threadTurns).
      if (scripted?.readError) return new RpcError(scripted.readError)
      const turns = scripted?.thread.turns ?? []
      const all =
        method === 'thread/turns/list'
          ? turns.map((t) => ({ ...t, items: [], itemsView: 'notLoaded' }))
          : turns.flatMap((t) => t.items.map((item) => ({ turnId: t.id, item, startedAtMs: item.startedAtMs ?? null, completedAtMs: item.completedAtMs ?? null })))
      const from = params.cursor ? Number(params.cursor) : 0
      const to = from + (params.limit ?? all.length)
      return { data: all.slice(from, to), nextCursor: to < all.length ? String(to) : null, backwardsCursor: null }
    }
    case 'turn/start':
      // A scripted thread takes a turn (running, as the real server answers), unless told to refuse it.
      if (!scripted) return undefined
      if (scripted.turnError) return new RpcError(scripted.turnError)
      return { turn: { id: `turn-${log.length}`, items: [], status: 'inProgress', error: null } }
    case 'thread/goal/set':
      // A goal Codex takes but starts no turn for (its budget is spent), as a real one can answer.
      if (!scripted) return undefined
      return { goal: { threadId: params.threadId, objective: params.objective ?? '', status: 'budgetLimited' } }
    case 'fake/hold':
      held.set(params.method, [])
      return {}
    case 'fake/release': {
      const waiting = held.get(params.method) ?? []
      held.delete(params.method)
      for (const release of waiting) release(params.result)
      return {}
    }
    case 'fake/echo':
      return params
    case 'skills/extraRoots/set':
      return {}
    default:
      return undefined
  }
}

// Loaded only to serve, so `--version` (run on every ensureCodexServer) starts as fast as Node can.
const { createServer } = await import('node:http')
const { WebSocketServer } = await import('ws')
removeSocket()
const http = createServer()
const wss = new WebSocketServer({ server: http })
wss.on('connection', (ws) => {
  connections.add(ws)
  ws.on('close', () => {
    connections.delete(ws)
    for (const t of threads.values()) t.clients.delete(ws)
  })
  ws.on('message', (data) => {
    const m = JSON.parse(String(data))
    if (m.id === undefined) return
    if (m.method === undefined) {
      // A response to a server request: one to a pending request resolves it, as the real server does.
      responses.push(m)
      for (const [threadId, t] of threads) {
        if (!t.pending.some((r) => r.id === m.id)) continue
        t.pending = t.pending.filter((r) => r.id !== m.id)
        toSubscribers(threadId, { method: 'serverRequest/resolved', params: { threadId, requestId: m.id } })
      }
      return
    }
    if (m.method === 'fake/crash') {
      console.error('fake codex crashed on request')
      process.exit(3)
    }
    if (!m.method.startsWith('fake/')) log.push({ method: m.method, params: m.params })
    if (m.method === 'fake/notify') ws.send(JSON.stringify({ method: 'fake/note', params: m.params }))
    if (held.has(m.method)) {
      held.get(m.method).push((result) => ws.send(JSON.stringify({ id: m.id, result: result ?? answer(m.method, m.params ?? {}, ws) })))
      return
    }
    const result = answer(m.method, m.params ?? {}, ws)
    // As the real one writes them (codex 0.173): a result id first, an error error first.
    if (result instanceof RpcError) ws.send(JSON.stringify({ error: { code: -32600, message: result.message }, id: m.id }))
    else ws.send(JSON.stringify(result === undefined ? { error: { code: -32601, message: `fake: no ${m.method}` }, id: m.id } : { id: m.id, result }))
  })
})
const exit = () => {
  removeSocket()
  releaseLock()
  process.exit(0)
}
const owner = Number(env.ORBIT_TEST_OWNER_PID) || null
const homeThere = () => Boolean(env.ORBIT_HOME) && existsSync(env.ORBIT_HOME)
// A home that was never there (one made later, or none) is not one that was removed.
let homeSeen = homeThere()
// unref: the server, not this watch, keeps the process alive.
setInterval(() => {
  const there = homeThere()
  if ((owner && stopped(owner)) || (homeSeen && !there)) exit()
  homeSeen ||= there
}, Number(env.FAKE_CODEX_WATCH_MS ?? 1000)).unref()
setTimeout(
  () =>
    afterHold(env.FAKE_CODEX_LISTEN_HOLD, () =>
      http.listen(target, () => {
        if (target !== path) symlinkSync(target, path)
        console.log(`fake codex listening on ${path} in ${process.cwd()}`)
      }),
    ),
  Number(env.FAKE_CODEX_LISTEN_DELAY_MS ?? 0),
)
process.on('SIGTERM', () => {
  if (env.FAKE_CODEX_DRAIN_MS) setTimeout(exit, Number(env.FAKE_CODEX_DRAIN_MS))
  else exit()
})
