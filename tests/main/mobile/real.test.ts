// @vitest-environment node
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MobileHost } from '../../../src/main/mobile/host'
import { mobileRun, targetOf } from '../../../src/main/mobile/run'
import { getRun, setNativeRef, setRunDone } from '../../../src/main/store/runs'
import { deferred } from '../../deferred'
import { pilot } from './host'

async function fixture() {
  const h = await pilot()
  onTestFinished(() => h.dispose())
  const session = h.runId
  const target = targetOf(getRun(h.deps.db, session)!)!
  let active = true
  const request = { subtype: 'can_use_tool' as const, tool_name: 'Bash', input: { command: 'npm test' } }
  const live = { request, generation: 'first' }
  const deps = { ...h.deps, claude: { currentRequest: () => live } }
  const open = () => mobileRun(deps, target, 'peer', () => active)
  const handle = open()
  const send = (request: object) => handle('peer', request)
  const reply = { action: 'reply', text: 'Run the checks', id: 'one', session }
  return { ...h, deps, target, session, open, handle, send, reply, live, revoke: () => { active = false } }
}

it('pins the native session and peer, rejects commands and deduplicates across host restarts', async () => {
  const h = await fixture()
  expect((await h.handle('other', { action: 'read' })).status).toBe('denied')
  expect((await h.send({ ...h.reply, session: 'other' })).status).toBe('denied')
  for (const text of [' ', '  /new', ' !run', 'a'.repeat(1001)]) {
    expect((await h.send({ ...h.reply, text })).status).toBe('invalid')
  }
  expect(await h.send(h.reply)).toEqual({ status: 'accepted' })
  const receipt = { action: 'receipt', session: h.session, id: h.reply.id }
  expect((await h.open()('peer', receipt)).status).toBe('accepted')
  expect((await h.handle('other', receipt)).status).toBe('denied')
  expect((await h.send({ ...receipt, id: 'missing' })).status).toBe('missing')
  expect(await h.open()('peer', h.reply)).toEqual({ status: 'accepted' })
  expect((await h.send({ ...h.reply, text: 'changed' })).status).toBe('conflict')
  expect(h.agent.callsOf('send')).toHaveLength(1)
  setNativeRef(h.deps.db, h.session, 'replaced')
  expect((await h.send({ action: 'read' })).status).toBe('denied')
})

it('rejects stale and unsupported approvals and never repeats a decision', async () => {
  const h = await fixture()
  await h.send(h.reply)
  h.agent.emit(h.session, { type: 'request.opened', kind: 'approval', providerRequestId: 'test', prompt: h.live.request })
  const decision = { action: 'deny', session: h.session, generation: 'first', id: 'two' }
  expect(await h.send({ action: 'read' })).toMatchObject({ command: 'npm test', generation: 'first' })
  h.live.request.tool_name = 'Write'
  expect(await h.send({ action: 'read' })).toMatchObject({ blocked: expect.any(String) })
  expect((await h.send(decision)).status).toBe('stale')
  h.live.request.tool_name = 'Bash'
  h.live.generation = 'second'
  expect((await h.send(decision)).status).toBe('stale')
  decision.generation = 'second'
  expect((await h.send(decision)).status).toBe('answered')
  expect((await h.open()('peer', decision)).status).toBe('answered')
  expect(h.agent.callsOf('answer').map(c => c.answer)).toEqual([{ kind: 'approval', decision: 'decline' }])
})

it('rechecks access immediately before delivery and keeps uncertain writes reserved', async () => {
  const h = await fixture()
  h.agent.beforeResume = async () => h.revoke()
  const images = [{ mediaType: 'text/plain', name: 'keep.txt', data: 'dGVzdA==' }]
  expect((await h.send({ ...h.reply, images })).status).toBe('denied')
  expect(h.agent.callsOf('send')).toHaveLength(0)
  // The message was recorded before resume. Its saved attachment still belongs to that record.
  expect(await readdir(join(h.root, 'attachments'))).toHaveLength(1)
  expect(h.deps.db.prepare('SELECT status FROM mobile_receipts').get()?.status).toBe('unknown')
})

it('validates mobile uploads before reserving a receipt or reading any Mac file', async () => {
  const h = await fixture()
  const file = { mediaType: 'text/plain', name: '/phone/folder/report.txt', data: 'dGVzdA==' }
  for (const images of [
    [{ mediaType: 'text/plain', path: '/private/host.txt' }],
    [{ ...file, path: '/private/host.txt' }],
    [{ ...file, data: 'bad!!' }],
    [{ ...file, mediaType: 'image/png', data: '' }],
    [{ ...file, mediaType: 'application/pdf' }],
    [{ mediaType: 'image/png', data: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') }],
    [file, { ...file, data: Buffer.alloc(10 * 1024 * 1024).toString('base64') }],
    Array.from({ length: 11 }, () => file),
  ]) {
    expect(await h.send({ ...h.reply, images })).toEqual({ status: 'invalid' })
  }
  expect(await h.handle('elsewhere', { ...h.reply, images: [file] })).toEqual({ status: 'denied' })
  expect(await h.send({ ...h.reply, text: '/command', images: [file] })).toEqual({ status: 'invalid' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  await expect(readdir(join(h.root, 'attachments'))).rejects.toHaveProperty('code', 'ENOENT')
  const request = { ...h.reply, text: '', images: [file] }
  expect(await h.send(request)).toEqual({ status: 'accepted' })
  expect(await h.open()('peer', request)).toEqual({ status: 'accepted' })
  const [send] = h.agent.callsOf('send')
  expect(send?.images).toMatchObject([{ name: 'report.txt', mediaType: 'text/plain' }])
  expect(await readFile(send!.images![0]!.path, 'utf8')).toBe('test')
  expect(h.agent.callsOf('send')).toHaveLength(1)
  h.agent.emit(h.session, { type: 'turn.completed' })
  const first = await h.send({ action: 'read' })
  expect(first).toMatchObject({ lastMessage: expect.any(String) })
  expect(await h.send({ ...request, id: 'two' })).toEqual({ status: 'accepted' })
  const second = await h.send({ action: 'read' })
  expect(second).toMatchObject({ lastMessage: expect.any(String), messages: [expect.any(String), expect.any(String), '', ''] })
  expect(second).not.toMatchObject({ lastMessage: 'lastMessage' in first ? first.lastMessage : undefined })
})

it('bounds assistant formatting in snapshots while leaving the original text available to copy', async () => {
  const h = await fixture()
  const rich = '# Heading\n\n3. Outer\n   - **nested**\n\n> Quote\n\n| Col | Value |\n| --- | :---: |\n| a | `b` |\n\n```ts\nx()\n```\n\n<script>alert(1)</script> [Web](https://example.test)'
  h.agent.emit(h.session, { type: 'message', role: 'assistant', text: rich, final: true })
  const page = await h.send({ action: 'read' })
  expect(page).toMatchObject({ messages: [expect.any(String), expect.any(String), rich],
    details: [null, expect.any(Object), { markdown: [
      { t: 'h', level: 1 }, { t: 'list', start: 3, items: [[{ t: 'p' }, { t: 'list' }]] }, { t: 'quote' },
      { t: 'table', align: [null, 'center'] }, { t: 'code', lang: 'ts', v: 'x()' },
      { t: 'p', c: [{ t: 'text', v: '<script>alert(1)</script> ' }, { t: 'link', href: 'https://example.test' }] },
    ] }] })
  const wideTable = 'a|'.repeat(300) + '\n' + '-|'.repeat(300) + ('\nx|').repeat(500)
  h.agent.emit(h.session, { type: 'message', role: 'assistant', text: wideTable, final: true })
  expect(await h.send({ action: 'read' })).toMatchObject({
    messages: [expect.any(String), expect.any(String), rich, wideTable],
    details: [null, expect.any(Object), expect.any(Object), null],
  })
  for (let i = 0; i < 12; i++) {
    h.agent.emit(h.session, { type: 'message', role: 'assistant', text: '**a** '.repeat(1_000) + i, final: true })
  }
  const bounded = await h.send({ action: 'read' })
  expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThan(64_000)
  if (!('messages' in bounded && 'roles' in bounded && 'details' in bounded) ||
      !Array.isArray(bounded.messages) || !Array.isArray(bounded.roles) || !Array.isArray(bounded.details)) throw new Error('Missing thread')
  expect(bounded.messages).toHaveLength(bounded.roles.length)
  expect(bounded.messages).toHaveLength(bounded.details.length)
})

it('keeps the newest text and aligns the cut to a Markdown block outside a fence', async () => {
  const h = await fixture()
  const conclusion = '# Conclusion\n\n' + 'Result '.repeat(810) + 'Done.'
  const text = 'Opening\n\n```ts\n' + 'x'.repeat(8_000) + '\n\ninside code\n```\n\n' + conclusion
  h.agent.emit(h.session, { type: 'message', role: 'assistant', text, final: true })
  expect(await h.send({ action: 'read' })).toMatchObject({
    messages: [expect.any(String), expect.any(String), '…\n\n' + conclusion],
    details: [null, expect.any(Object), { markdown: [{ t: 'p' }, { t: 'h', level: 1 }, { t: 'p' }] }],
  })
})

it('keeps the conclusion formatted when the excerpt starts in a long code block', async () => {
  const h = await fixture()
  const text = '~~~ts\n' + 'code line\n'.repeat(800) + '~~~\n\n## Result\n\nDone.'
  h.agent.emit(h.session, { type: 'message', role: 'assistant', text, final: true })
  expect(await h.send({ action: 'read' })).toMatchObject({
    messages: [expect.any(String), expect.any(String), expect.stringMatching(/## Result\n\nDone\.$/)],
    details: [null, expect.any(Object), { markdown: [{ t: 'p' }, { t: 'code' }, { t: 'h', level: 2 }, { t: 'p' }] }],
  })
})

it('does not split a grapheme when there is no nearby Markdown boundary', async () => {
  const h = await fixture()
  const tail = 'x'.repeat(5_992) + 'END'
  const text = 'old'.repeat(50) + '👩🏽‍💻' + tail
  h.agent.emit(h.session, { type: 'message', role: 'assistant', text, final: true })
  expect(await h.send({ action: 'read' })).toMatchObject({
    messages: [expect.any(String), expect.any(String), '…\n\n' + tail],
  })
})

function pipe() {
  const stream = new PassThrough()
  const sent: string[] = []
  const write = (value: object | string) => stream.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\n')
  const output = createInterface({ input: stream })
  return {
    lines: output[Symbol.asyncIterator](),
    closed: once(output, 'close').then(() => undefined),
    start: vi.fn(async (_peer?: string, _identity?: object) => ({ address: 'address', identity: { secret: 'private' } })),
    stop: vi.fn(() => { stream.end() }),
    disconnect: () => stream.end(),
    send: (value: string) => sent.push(value),
    sent, write,
    request: (request: object, peer = 'peer') => write({ peer, request }),
    async receive() {
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { interval: 5 })
      return sent.shift()!
    },
  }
}

it.each(['restart', 'close', 'window', 'home', 'legacy home'] as const)('persists only a confirmed, attached phone and honors %s', async mode => {
  const h = await fixture()
  const pipes = Array.from({ length: 4 }, pipe)
  const [invite, mac, live, restored] = pipes
  let secret = ''
  const vault = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => { secret = value; return Buffer.from('sealed') },
    decryptStringAsync: async (buffer: Buffer) => {
      expect(buffer.toString()).toBe('sealed')
      return { result: secret, shouldReEncrypt: false }
    },
  }
  const problem = vi.fn()
  const changed = vi.fn()
  const connect = () => new MobileHost(h.deps, vault, () => pipes.shift()!, problem, changed)
  const first = connect()
  const home = mode === 'home' || mode === 'legacy home'
  first.start(home ? 'home' : h.target)
  const { token, orbit: version } = JSON.parse(await mac.receive())
  expect(version).toBe(home ? 3 : 2)
  for (const orbit of [undefined, 1, home ? 2 : 3]) {
    invite.request({ action: 'pair', orbit, text: token })
    expect(JSON.parse(await invite.receive()).status).toBe('denied')
  }
  invite.request({ action: 'pair', orbit: version, text: token })
  const { code } = JSON.parse(await invite.receive())
  expect(await mac.receive()).toBe('code')
  mac.write(code)
  expect(await mac.receive()).toBe('connecting')
  invite.request({ action: 'claim' })
  expect(JSON.parse(await invite.receive()).status).toBe('paired')
  live.request(h.reply)
  expect(JSON.parse(await live.receive()).status).toBe('denied')
  expect(connect().state).toBe('off')
  live.request({ action: 'summary', text: statusKey })
  expect(JSON.parse(await live.receive())).toEqual({ status: 'denied' })
  live.request({ action: 'read' })
  expect(await mac.receive()).toBe('connected')
  if (mode !== 'restart' && !home) {
    if (mode === 'close') mac.write('revoke')
    else mac.stop()
    await vi.waitFor(() => expect(first.state).toBe('off'), { interval: 5 })
    expect(connect().state).toBe('off')
    return
  }
  mac.write('displayed')
  const page = JSON.parse(await live.receive())
  if (home) expect(page.cards).toHaveLength(1)
  else expect(page.session).toBe(h.session)
  const reply = home ? { ...h.reply, session: page.cards[0].session } : h.reply
  live.request(reply)
  expect(JSON.parse(await live.receive()).status).toBe('accepted')
  expect(first.interactive).toBe(false)
  await first.setControls(true)
  expect(first.interactive).toBe(home)
  expect(first.workEnabled).toBe(home)
  if (mode === 'legacy home') {
    const previous = JSON.parse(secret)
    delete previous.work
    secret = JSON.stringify(previous)
  }
  live.request({ action: 'summary', ...(home ? {} : { text: statusKey }) })
  expect(JSON.parse(await live.receive()).status).toBe(home ? 'ok' : 'denied')
  first.stop()
  expect(first.interactive).toBe(false)
  const cancelled = connect()
  changed.mockClear()
  cancelled.start()
  expect(cancelled.state).toBe('connecting')
  expect(cancelled.hasGrant).toBe(true)
  cancelled.stop()
  expect(changed).toHaveBeenCalledTimes(2)
  const next = connect()
  expect(next.state).toBe('offline')
  next.start()
  restored.request(reply)
  expect(JSON.parse(await restored.receive()).status).toBe('accepted')
  expect(restored.start).toHaveBeenCalledWith('peer', { secret: 'private' })
  expect(h.agent.callsOf('send')).toHaveLength(1)
  expect(next.interactive).toBe(home)
  expect(next.workEnabled).toBe(mode === 'home')
  if (mode === 'legacy home') {
    restored.request({ action: 'work', workSection: 'tasks' })
    expect(await response(restored)).toEqual({ status: 'locked' })
    restored.request({ action: 'workTaskAdd', text: 'Review', id: 'test' })
    expect(await response(restored)).toEqual({ status: 'locked' })
    await next.setControls(true)
    expect(next.workEnabled).toBe(true)
    expect(JSON.parse(secret)).toMatchObject({ work: true, interactive: true })
  }
  await next.setControls(false)
  expect(next.workEnabled).toBe(false)
  expect(next.interactive).toBe(false)
  next.revoke()
  expect(connect().state).toBe('off')
  expect(h.deps.db.prepare('SELECT * FROM mobile_receipts').all()).toEqual([])
  expect(problem).not.toHaveBeenCalled()
})

const statusKey = 'nodekey:' + 'a'.repeat(64)
const replacementKey = 'nodekey:' + 'b'.repeat(64)

async function statusHost(...helpers: ReturnType<typeof pipe>[]) {
  const h = await fixture()
  const foreground = pipe()
  // Status updates are part of controls.
  const grant = { peer: 'peer', target: 'home', identity: { secret: 'foreground' }, interactive: true, work: true }
  const sealed = JSON.stringify(grant)
  h.deps.db.prepare('INSERT INTO mobile_grant(id,sealed) VALUES(1,?)').run(Buffer.from(sealed))
  const vault = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async () => ({ result: sealed, shouldReEncrypt: false }),
  }
  const pipes = [foreground, ...helpers]
  const launch = vi.fn((_pairing: boolean) => pipes.shift()!)
  const problem = vi.fn()
  const host = new MobileHost(h.deps, vault, launch, problem)
  host.start()
  onTestFinished(() => host.stop())
  foreground.request({ action: 'read' })
  const { cards } = JSON.parse(await foreground.receive())
  return { ...h, host, foreground, launch, problem, card: cards[0].session }
}

const response = async (p: ReturnType<typeof pipe>) => JSON.parse(await p.receive())

it('gives only authenticated Home summaries their own status helper and restricts its requests', async () => {
  const status = pipe()
  status.start.mockResolvedValue({ address: 'status address', identity: { secret: 'status identity' } })
  const h = await statusHost(status)
  const request = { action: 'summary', text: statusKey }
  h.foreground.request(request, 'other')
  expect(await response(h.foreground)).toEqual({ status: 'denied' })
  for (const text of ['not a node key', statusKey.toUpperCase(), statusKey + '\n']) {
    h.foreground.request({ ...request, text })
    expect(await response(h.foreground)).toMatchObject({ status: 'ok' })
  }
  h.foreground.request({ action: 'subscribe', text: statusKey })
  expect(await response(h.foreground)).toEqual({ status: 'denied' })
  expect(h.launch).toHaveBeenCalledTimes(1)

  h.foreground.request({ ...request, id: h.card })
  expect(await response(h.foreground)).toEqual({ status: 'ok', explore: expect.any(String) })
  h.foreground.request({ ...request, id: h.card })
  const foreground = await response(h.foreground)
  expect(foreground).toEqual({ status: 'ok', address: 'status address', explore: expect.any(String) })
  expect(h.launch.mock.calls).toEqual([[false], [false]])
  expect(status.start.mock.calls).toEqual([[statusKey]])
  const { viewing, ...snapshot } = JSON.parse(foreground.explore)
  expect(viewing).toBe(snapshot.items[0].key)

  status.request({ action: 'summary' }, statusKey)
  const background = await response(status)
  expect(background).toEqual({ status: 'ok', explore: expect.any(String) })
  expect(JSON.parse(background.explore)).toEqual(snapshot)
  expect(background.explore).not.toContain(h.card)
  status.request({ action: 'summary' })
  expect(await response(status)).toEqual({ status: 'denied' })
  for (const restricted of [{ action: 'read' }, { action: 'explore' }, h.reply,
    { action: 'unsubscribe' }, { action: 'summary', session: viewing }, { ...request }, { action: 'summary', id: h.card }]) {
    status.request(restricted, statusKey)
    expect(await response(status)).toEqual({ status: 'denied' })
  }
  expect(h.agent.callsOf('send')).toHaveLength(0)

  h.foreground.request({ ...request, session: viewing })
  expect(await response(h.foreground)).toMatchObject({ status: 'ok', address: 'status address', session: h.card })
  expect(status.start).toHaveBeenCalledTimes(1)
  h.foreground.request({ action: 'unsubscribe' }, 'other')
  expect(await response(h.foreground)).toEqual({ status: 'denied' })
  expect(status.stop).not.toHaveBeenCalled()
  h.foreground.request({ action: 'unsubscribe' })
  expect(await response(h.foreground)).toEqual({ status: 'ok' })
  expect(status.stop).toHaveBeenCalledTimes(1)
})

it('serves status updates only while controls are on and stops the helper when they are turned off', async () => {
  const status = pipe()
  const restarted = pipe()
  const h = await statusHost(status, restarted)
  const summary = async (request: object) => {
    h.foreground.request(request)
    return response(h.foreground)
  }
  const subscribe = { action: 'summary', text: statusKey }
  expect(await summary({ action: 'summary' })).toEqual({ status: 'ok', explore: expect.any(String) })
  expect(await summary(subscribe)).not.toHaveProperty('address')
  expect(await summary(subscribe)).toMatchObject({ status: 'ok', address: 'address' })

  await h.host.setControls(false)
  expect(h.host.interactive).toBe(false)
  await status.closed
  expect(status.stop).toHaveBeenCalledTimes(1)
  for (const request of [{ action: 'summary' }, subscribe, { ...subscribe, id: h.card }]) {
    expect(await summary(request)).toEqual({ status: 'locked' })
  }
  expect(await summary({ action: 'subscribe', text: statusKey })).toEqual({ status: 'denied' })
  h.foreground.request(subscribe, 'other')
  expect(await response(h.foreground)).toEqual({ status: 'denied' })
  expect(h.launch).toHaveBeenCalledTimes(2)
  // A phone turning its updates off can still stop asking.
  expect(await summary({ action: 'unsubscribe' })).toEqual({ status: 'ok' })
  expect(h.host.state).toBe('paired')

  await h.host.setControls(true)
  expect(await summary({ action: 'summary' })).toEqual({ status: 'ok', explore: expect.any(String) })
  expect(await summary(subscribe)).not.toHaveProperty('address')
  expect(await summary(subscribe)).toMatchObject({ status: 'ok', address: 'address' })
  expect(restarted.start.mock.calls).toEqual([[statusKey]])
  restarted.request({ action: 'summary' }, statusKey)
  expect(await response(restarted)).toEqual({ status: 'ok', explore: expect.any(String) })
  expect(h.problem).not.toHaveBeenCalled()
})

it('replaces the helper on key change and keeps foreground summary working through helper errors', async () => {
  const first = pipe()
  const broken = pipe()
  const replacement = pipe()
  broken.start.mockRejectedValue(new Error('Relay unavailable'))
  const h = await statusHost(first, broken, replacement)
  const summary = async (text: string) => {
    h.foreground.request({ action: 'summary', text })
    return response(h.foreground)
  }
  expect(await summary(statusKey)).not.toHaveProperty('address')
  const firstSnapshot = await summary(statusKey)
  expect(firstSnapshot.address).toBe('address')
  expect(await summary(replacementKey)).toEqual({ status: 'ok', explore: firstSnapshot.explore })
  expect(first.stop).toHaveBeenCalledTimes(1)
  expect(broken.stop).toHaveBeenCalledTimes(1)
  expect(await summary(replacementKey)).not.toHaveProperty('address')
  expect((await summary(replacementKey)).address).toBe('address')
  expect(replacement.start.mock.calls).toEqual([[replacementKey]])
  replacement.write('broken envelope')
  await replacement.closed
  expect(replacement.stop).toHaveBeenCalledTimes(1)
  expect(await summary('')).toEqual({ status: 'ok', explore: firstSnapshot.explore })
  expect(h.host.state).toBe('paired')
  expect(h.problem).not.toHaveBeenCalled()
})

it('expires the status helper 24 hours after its last authenticated foreground renewal', async () => {
  const status = pipe()
  const replacement = pipe()
  const h = await statusHost(status, replacement)
  const hour = 60 * 60 * 1000
  const request = { action: 'summary', text: statusKey }
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const summary = async (peer = 'peer', value: object = request) => {
      h.foreground.request(value, peer)
      return response(h.foreground)
    }
    expect(await summary()).not.toHaveProperty('address')
    expect(await summary()).toMatchObject({ address: 'address' })
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(23 * hour)
    expect(await summary()).toMatchObject({ address: 'address' })
    expect(status.start).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(22 * hour)
    status.request({ action: 'summary' }, statusKey)
    expect(await response(status)).toMatchObject({ status: 'ok' })
    expect(await summary('other')).toEqual({ status: 'denied' })
    expect(await summary('peer', { action: 'summary' })).not.toHaveProperty('address')
    expect(status.stop).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2 * hour)
    await status.closed
    expect(status.stop).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(await summary()).not.toHaveProperty('address')
    expect(await summary()).toMatchObject({ address: 'address' })
    expect(replacement.start).toHaveBeenCalledWith(statusKey)
    expect(vi.getTimerCount()).toBe(1)
    expect(await summary('peer', { action: 'unsubscribe' })).toEqual({ status: 'ok' })
    expect(vi.getTimerCount()).toBe(0)
    expect(h.host.state).toBe('paired')
  } finally {
    h.host.stop()
    vi.useRealTimers()
  }
})

it('refuses a background poll after the lease deadline even if the expiry timer has not fired', async () => {
  const status = pipe()
  const h = await statusHost(status)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    h.foreground.request({ action: 'summary', text: statusKey })
    expect(await response(h.foreground)).not.toHaveProperty('address')
    h.foreground.request({ action: 'summary', text: statusKey })
    expect(await response(h.foreground)).toMatchObject({ address: 'address' })
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000)
    status.request({ action: 'summary' }, statusKey)
    await status.closed
    expect(status.sent).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    h.host.stop()
    vi.useRealTimers()
  }
})

it('rechecks card eligibility after the helper address becomes available', async () => {
  const status = pipe()
  const pending = deferred<Awaited<ReturnType<typeof status.start>>>()
  status.start.mockReturnValue(pending.promise)
  const h = await statusHost(status)
  h.foreground.request({ action: 'summary' })
  const { explore } = await response(h.foreground)
  const key = JSON.parse(explore).items[0].key
  h.foreground.request({ action: 'summary', text: statusKey, session: key, id: h.card })
  await vi.waitFor(() => expect(status.start).toHaveBeenCalledWith(statusKey))
  expect(await response(h.foreground)).toMatchObject({ status: 'ok', session: h.card })
  h.foreground.request({ action: 'read' })
  expect(await response(h.foreground)).toMatchObject({ status: 'ok', cards: expect.any(Array) })
  setRunDone(h.deps.db, h.session, true)
  pending.resolve({ address: 'address', identity: { secret: 'status' } })
  h.foreground.request({ action: 'summary', text: statusKey, session: key, id: h.card })
  const updated = await response(h.foreground)
  expect(updated.address).toBe('address')
  expect(updated.session).toBeUndefined()
  expect(JSON.parse(updated.explore)).toMatchObject({ items: [] })
  expect(JSON.parse(updated.explore).viewing).toBeUndefined()
})

it.each(['revoke', 'stop', 'disconnect'] as const)('stops the status listener on %s during startup', async mode => {
  const status = pipe()
  const pending = deferred<Awaited<ReturnType<typeof status.start>>>()
  status.start.mockReturnValue(pending.promise)
  const h = await statusHost(status)
  h.foreground.request({ action: 'summary', text: statusKey })
  await vi.waitFor(() => expect(status.start).toHaveBeenCalledWith(statusKey))
  expect(await response(h.foreground)).toEqual({ status: 'ok', explore: expect.any(String) })
  if (mode === 'disconnect') h.foreground.disconnect()
  else h.host[mode]()
  await status.closed
  expect(status.stop).toHaveBeenCalledTimes(1)
  pending.resolve({ address: 'late address', identity: { secret: 'status' } })
  await new Promise(resolve => setImmediate(resolve))
  expect(h.foreground.sent).toEqual([])
  expect(status.sent).toEqual([])
  // A helper that drops its transport is the unexpected stop a saved pairing reconnects from by itself.
  expect(h.host.state).toBe({ revoke: 'off', stop: 'offline', disconnect: 'connecting' }[mode])
  expect(h.host.retrying).toBe(mode === 'disconnect')
  expect(h.problem).not.toHaveBeenCalled()
})

async function pairing() {
  const h = await fixture()
  const pipes = [pipe(), pipe(), pipe()]
  const [invite, mac, listener] = pipes as [ReturnType<typeof pipe>, ReturnType<typeof pipe>, ReturnType<typeof pipe>]
  const launch = vi.fn((_pairing: boolean) => pipes.shift()!)
  const vault = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async () => { throw new Error('No saved grant') },
  }
  const problem = vi.fn()
  const host = new MobileHost(h.deps, vault, launch, problem)
  onTestFinished(() => host.stop())
  host.start('home')
  const { token } = await response(mac)
  const pair = (peer: string) => invite.request({ action: 'pair', text: token, orbit: 3 }, peer)
  pair('peer')
  const { code } = await response(invite)
  expect(await mac.receive()).toBe('code')
  return { ...h, host, pipes, invite, mac, listener, launch, problem, pair, code }
}

it('prevents an expired Home invitation from creating a status helper', async () => {
  const h = await pairing()
  h.mac.write(h.code)
  expect(await h.mac.receive()).toBe('connecting')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_001)
  try {
    h.invite.request({ action: 'claim' })
    expect(await response(h.invite)).toEqual({ status: 'denied' })
    h.invite.request({ action: 'summary', text: statusKey })
    expect(await response(h.invite)).toEqual({ status: 'denied' })
    expect(h.launch.mock.calls).toEqual([[false], [true], [false]])
    expect(h.host.hasGrant).toBe(false)
  } finally { clock.mockRestore() }
})

it.each(['before', 'after'] as const)('cancels pairing when a second device presents the code %s the PIN', async when => {
  const h = await pairing()
  if (when === 'after') {
    h.mac.write(h.code)
    expect(await h.mac.receive()).toBe('connecting')
  }
  h.pair('intruder')
  expect(await response(h.invite)).toEqual({ status: 'denied' })
  expect(await h.mac.receive()).toBe('cancelled')
  expect(h.invite.stop).toHaveBeenCalledTimes(1)
  expect(h.listener.stop).toHaveBeenCalledTimes(when === 'after' ? 1 : 0)
  // The attempt is over at once, while the window stays on its notice.
  expect(h.host.state).toBe('off')
  expect(h.mac.stop).not.toHaveBeenCalled()
  h.mac.write(h.code)
  h.mac.write('revoke')
  await new Promise(resolve => setImmediate(resolve))
  expect(h.mac.sent).toEqual([])
  expect(h.host.hasGrant).toBe(false)
  expect(h.problem).not.toHaveBeenCalled()
  // Starting again closes the old window.
  h.pipes.push(pipe(), pipe())
  h.host.start('home')
  expect(h.mac.stop).toHaveBeenCalledTimes(1)
  expect(h.host.state).toBe('connecting')
})

it('keeps the invite when the first device retries its own request', async () => {
  const h = await pairing()
  h.pair('peer')
  expect(await response(h.invite)).toEqual({ status: 'denied' })
  h.mac.write(h.code)
  expect(await h.mac.receive()).toBe('connecting')
  h.invite.request({ action: 'claim' })
  expect(await response(h.invite)).toEqual({ status: 'paired', address: 'address' })
  expect(h.invite.stop).not.toHaveBeenCalled()
  expect(h.problem).not.toHaveBeenCalled()
})

it('stops the listener a PIN was still opening when a second device cancels pairing', async () => {
  const h = await pairing()
  const pending = deferred<Awaited<ReturnType<typeof h.listener.start>>>()
  h.listener.start.mockReturnValue(pending.promise)
  h.mac.write(h.code)
  await vi.waitFor(() => expect(h.listener.start).toHaveBeenCalledWith('peer'))
  h.pair('intruder')
  expect(await h.mac.receive()).toBe('cancelled')
  expect(h.listener.stop).toHaveBeenCalledTimes(1)
  pending.resolve({ address: 'address', identity: { secret: 'late' } })
  await new Promise(resolve => setImmediate(resolve))
  expect(h.mac.sent).toEqual([])
  expect(h.host.state).toBe('off')
  expect(h.problem).not.toHaveBeenCalled()
  h.host.stop()
  expect(h.mac.stop).toHaveBeenCalledTimes(1)
})
