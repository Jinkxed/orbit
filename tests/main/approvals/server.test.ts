// @vitest-environment node
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { ApprovalServer, type ApprovalServerDeps } from '../../../src/main/approvals/server'
import { forwarderCommand } from '../../../src/main/hooks/claudeSettings'
import type { HookProvider } from '../../../src/shared/approvalHook'
import { run } from '../../scripts/run'
import { mkdirSync } from 'node:fs'


let root: string
let socketPath: string
let servers: ApprovalServer[]

beforeEach(() => {
  // Short: a Unix socket path must fit in 104 bytes.
  root = mkdtempSync(join(tmpdir(), 'oa-'))
  socketPath = join(root, 'run', 'a.sock')
  servers = []
})
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()))
  rmSync(root, { recursive: true, force: true })
})

const request = (over: Record<string, unknown> = {}) => ({
  session_id: 'sess-1',
  transcript_path: '/tmp/none.jsonl',
  cwd: '/Users/me/work',
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'npm test' },
  permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'session' }],
  ...over,
})

async function start(over: Partial<ApprovalServerDeps> = {}) {
  const onChange = vi.fn()
  const server = new ApprovalServer({ home: '/Users/me', drivenByOrbit: () => false, onChange, log: () => {}, ...over })
  servers.push(server)
  expect(await server.listen(socketPath)).toBe(true)
  return { server, onChange }
}

/** A fake forwarder: sends one line, resolves with everything Orbit wrote back once Orbit closes. */
function fakeClient(line: string): { done: Promise<string>; close(): void } {
  const s = connect(socketPath)
  let out = ''
  s.setEncoding('utf8')
  s.on('data', (d) => (out += d))
  const done = new Promise<string>((r) => s.on('close', () => r(out)))
  s.on('error', () => {})
  s.write(`${line}\n`)
  return { done, close: () => s.destroy() }
}

const envelope = (provider: string, req: unknown, wait = 30) => JSON.stringify({ orbit: 1, provider, wait, request: req })

type Ran = { code: number | null; stdout: string; ms: number }

/** An installed hook command, run as Claude runs one (`sh -c`; Codex runs its own the same way), `stdin` its input. */
async function viaShell(command: string, stdin: string, shell = ['/bin/sh', '-c']): Promise<Ran> {
  const t0 = Date.now()
  const { status, stdout } = await run(shell[0]!, [...shell.slice(1), command], { input: stdin })
  return { code: status, stdout, ms: Date.now() - t0 }
}

/**
 * The real forwarder under macOS's perl, run from its installed command (forwarderCommand) through the shell. A
 * provider or wait the forwarder refuses goes into the command as given, as a hand-edited entry would carry it.
 */
const forward = (provider: string, wait: number | string, stdin: string, sock = socketPath, mode: 'approve' | 'notify' = 'approve'): Promise<Ran> =>
  viaShell(forwarderCommand(sock, provider as HookProvider, mode === 'approve' ? { approve: wait as number } : { notify: String(wait) }), stdin)

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10))
  expect(check()).toBe(true)
}

/** Resolves once `event` has been called `n` times: on its call, not by a deadline. */
const called = (event: Mock, n = 1) =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (event.mock.calls.length >= n) resolve()
    }
    event.mockImplementation(check)
    check()
  })

/**
 * Waits for the server to hold the request a spawned forwarder sent, on the onChange it calls as one arrives rather than
 * by a deadline: how soon a shell and perl start depends on the machine's load, which is not what is tested. A
 * forwarder that ends first fails at once, with what it said.
 */
const heldFrom = (onChange: Mock, run: Promise<{ code: number | null; stdout: string }>) =>
  Promise.race([
    called(onChange),
    run.then((r) => {
      if (!onChange.mock.calls.length) throw new Error(`the forwarder ended before Orbit held its request: exit ${r.code}, ${JSON.stringify(r.stdout)}`)
    }),
  ])

describe('ApprovalServer', () => {
  it('listens owner-only: the folder 0700 and the socket 0600', async () => {
    await start()
    expect(statSync(join(root, 'run')).mode & 0o777).toBe(0o700)
    expect(statSync(socketPath).mode & 0o777).toBe(0o600)
  })

  it('holds a request as an open approval for its session until answered, then writes the hook output and closes', async () => {
    const { server, onChange } = await start()
    const client = fakeClient(envelope('claude', request(), 1800))
    await until(() => server.list().length === 1)
    const [view] = server.list()
    expect(view).toMatchObject({ provider: 'claude', sessionId: 'sess-1', tool: 'Bash', details: ['npm test'], cwd: '~/work', always: 'Bash(npm test) for this session' })
    expect(Date.parse(view!.expiresAt) - Date.parse(view!.at)).toBe(1_800_000)
    expect(server.forSession('claude', 'sess-1')).toHaveLength(1)
    expect(server.forSession('codex', 'sess-1')).toHaveLength(0)
    expect(server.waiting('claude', 'sess-1')).toBe(true)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('claude', 'sess-1')
    expect(server.answer(view!.id, 'always')).toEqual({ ok: true })
    expect(JSON.parse(await client.done)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'session' }] },
      },
    })
    expect(server.list()).toEqual([])
    expect(server.waiting('claude', 'sess-1')).toBe(false)
    expect(server.answer(view!.id, 'deny')).toEqual({ ok: false, reason: 'gone' })
  })

  it('refuses an allow of a cut input unless the whole input was opened; deny is always taken', async () => {
    const { server } = await start()
    const client = fakeClient(envelope('claude', request({ tool_input: { command: 'x'.repeat(3000) } })))
    await until(() => server.list().length === 1)
    const [view] = server.list()
    expect(view!.cut).toBe('Input truncated, 1000 more characters')
    expect(view!.expandable).toBe(true)
    // The whole input is fetched on Show full input, not sent with every thread read.
    expect(view).not.toHaveProperty('full')
    expect(server.full(view!.id)).toBe('x'.repeat(3000))
    expect(server.full('nope')).toBeNull()
    expect(server.answer(view!.id, 'allow')).toEqual({ ok: false, reason: 'not_shown' })
    expect(server.answer(view!.id, 'always')).toEqual({ ok: false, reason: 'not_shown' })
    expect(server.list()).toHaveLength(1)
    expect(server.answer(view!.id, 'allow', true)).toEqual({ ok: true })
    expect(JSON.parse(await client.done)).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } })
  })

  it('an input too long to show can only be denied', async () => {
    const { server } = await start()
    const client = fakeClient(envelope('codex', request({ tool_input: { command: 'x'.repeat(250_000) } })))
    await until(() => server.list().length === 1)
    const [view] = server.list()
    expect(view!.expandable).toBe(false)
    expect(server.full(view!.id)).toBeNull()
    expect(server.answer(view!.id, 'allow', true)).toEqual({ ok: false, reason: 'not_shown' })
    expect(server.answer(view!.id, 'deny')).toEqual({ ok: true })
    expect(JSON.parse(await client.done)).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } })
  })

  it('drops the box when the hook goes away (answered in the app, or its process killed)', async () => {
    const { server, onChange } = await start()
    const client = fakeClient(envelope('claude', request()))
    await until(() => server.list().length === 1)
    const [view] = server.list()
    client.close()
    await until(() => server.list().length === 0)
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(server.answer(view!.id, 'allow')).toEqual({ ok: false, reason: 'gone' })
  })

  it('lets go when the wait ends, writing nothing, so the app prompt decides', async () => {
    const { server } = await start()
    const t0 = Date.now()
    const client = fakeClient(envelope('codex', request({ permission_suggestions: undefined }), 1))
    await until(() => server.list().length === 1)
    expect(server.list()[0]!.always).toBeNull()
    // Orbit lets go half a second before the forwarder's own wait ends.
    expect(await client.done).toBe('')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(450)
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(server.list()).toEqual([])
  })

  it('answers nothing and shows nothing for a session Orbit drives, a question, or a request it cannot read', async () => {
    const drivenByOrbit = vi.fn((_p: string, sid: string) => sid === 'mine')
    const { server, onChange } = await start({ drivenByOrbit })
    expect(await fakeClient(envelope('codex', request({ session_id: 'mine' }))).done).toBe('')
    expect(drivenByOrbit).toHaveBeenCalledWith('codex', 'mine')
    expect(await fakeClient(envelope('claude', request({ tool_name: 'AskUserQuestion' }))).done).toBe('')
    expect(await fakeClient('garbage').done).toBe('')
    expect(await fakeClient(envelope('claude', request({ hook_event_name: 'Stop' }))).done).toBe('')
    expect(server.list()).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
  })

  it('answers allow at once, with no box and no change, for a request autoAllow takes; plain allow, never a grant', async () => {
    const autoAllow = vi.fn((r: { tool: string }) => r.tool === 'Bash')
    const { server, onChange } = await start({ autoAllow })
    expect(JSON.parse(await fakeClient(envelope('claude', request())).done)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    })
    expect(autoAllow).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', sessionId: 'sess-1', tool: 'Bash', input: { command: 'npm test' } }))
    expect(server.list()).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
    // One it does not take shows the box as ever.
    fakeClient(envelope('claude', request({ tool_name: 'Write', tool_input: { file_path: '/tmp/x' } })))
    await until(() => server.list().length === 1)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('caps open requests per session and in all: one over a cap goes to its app prompt, never allowed, and the open ones stand', async () => {
    // Orbit would allow a `git status` unseen; over a cap, not even that.
    const autoAllow = vi.fn((r: { input: Record<string, unknown> }) => r.input['command'] === 'git status')
    const { server } = await start({ autoAllow, maxOpen: { perSession: 2, total: 3 } })
    const asked = () => autoAllow.mock.calls.map(([r]) => r.input['command'])
    const ask = (session: string, command: string) => fakeClient(envelope('claude', request({ session_id: session, tool_input: { command } }), 1800))
    const first = ask('sess-1', 'npm test')
    ask('sess-1', 'npm run lint')
    await until(() => server.forSession('claude', 'sess-1').length === 2)
    // A third for the same session: closed with nothing written, so the app's own prompt decides.
    await expect(ask('sess-1', 'git status').done).resolves.toBe('')
    await expect(ask('sess-1', 'npm run build').done).resolves.toBe('')
    expect(asked()).toEqual(['npm test', 'npm run lint'])
    // Another session has room until the total is reached.
    ask('sess-2', 'npm test')
    await until(() => server.list().length === 3)
    await expect(ask('sess-3', 'git status').done).resolves.toBe('')
    expect(asked()).toEqual(['npm test', 'npm run lint', 'npm test'])
    expect(server.forSession('claude', 'sess-1').map((v) => v.details)).toEqual([['npm test'], ['npm run lint']])
    // The open ones are answered as ever, and an answer makes room again.
    expect(server.answer(server.forSession('claude', 'sess-1')[0]!.id, 'deny')).toEqual({ ok: true })
    expect(JSON.parse(await first.done)).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } })
    await expect(ask('sess-1', 'git status').done).resolves.toContain('"behavior":"allow"')
  })

  it('never asks autoAllow about a session Orbit drives, a question, or a Codex thread it may not hold', async () => {
    const autoAllow = vi.fn(() => true)
    await start({ autoAllow, drivenByOrbit: (_p, sid) => sid === 'mine', holdsCodex: () => false })
    expect(await fakeClient(envelope('claude', request({ session_id: 'mine' }))).done).toBe('')
    expect(await fakeClient(envelope('claude', request({ tool_name: 'AskUserQuestion' }))).done).toBe('')
    expect(await fakeClient(envelope('codex', request())).done).toBe('')
    expect(autoAllow).not.toHaveBeenCalled()
  })

  it('drops a request bigger than it accepts without reading it', async () => {
    const { server } = await start()
    const big = envelope('claude', request({ tool_input: { command: 'x'.repeat(1_100_000) } }))
    expect(await fakeClient(big).done).toBe('')
    expect(server.list()).toEqual([])
  })

  it('lets a Claude request go once its session moved on in the app (its record shows the call ran)', async () => {
    let moved = false
    const check = vi.fn(async () => moved)
    const movedOn = vi.fn(() => check)
    const { server } = await start({ movedOn, checkEveryMs: 20 })
    const client = fakeClient(envelope('claude', request()))
    await until(() => server.list().length === 1)
    // One watch per request, checked again and again.
    expect(movedOn).toHaveBeenCalledTimes(1)
    await until(() => check.mock.calls.length > 1)
    expect(server.list()).toHaveLength(1)
    moved = true
    expect(await client.done).toBe('')
    expect(server.list()).toEqual([])
  })

  it('never checks Codex requests against a record (Codex shows its prompt only after the hook)', async () => {
    const movedOn = vi.fn(() => async () => true)
    const { server } = await start({ movedOn, checkEveryMs: 10 })
    fakeClient(envelope('codex', request()))
    await until(() => server.list().length === 1)
    await new Promise((r) => setTimeout(r, 60))
    expect(movedOn).not.toHaveBeenCalled()
    expect(server.list()).toHaveLength(1)
  })

  it('holds a Codex request only while Chad can see it in Orbit, and lets it go when he no longer can', async () => {
    let visible = false
    const holdsCodex = vi.fn((sid: string) => visible && sid === 'sess-1')
    const { server, onChange } = await start({ holdsCodex })
    // Not visible: released at once with nothing written, so the Codex app prompts now.
    expect(await fakeClient(envelope('codex', request())).done).toBe('')
    expect(holdsCodex).toHaveBeenCalledWith('sess-1')
    expect(onChange).not.toHaveBeenCalled()
    visible = true
    const held = fakeClient(envelope('codex', request()))
    await until(() => server.list().length === 1)
    server.recheckHolds()
    expect(server.list()).toHaveLength(1)
    // The window lost focus and the thread is not open: the next recheck lets it go.
    visible = false
    server.recheckHolds()
    expect(await held.done).toBe('')
    expect(server.list()).toEqual([])
  })

  it('never applies the Codex hold to Claude, whose dialog runs beside the hook', async () => {
    const { server } = await start({ holdsCodex: () => false })
    fakeClient(envelope('claude', request()))
    await until(() => server.list().length === 1)
    server.recheckHolds()
    expect(server.list()).toHaveLength(1)
  })

  it('closes a connection that never sends its request line', async () => {
    const { server } = await start({ requestLineMs: 50 })
    const s = connect(socketPath)
    s.on('error', () => {})
    const closed = new Promise<void>((r) => s.on('close', () => r()))
    s.write('{"orbit":1')
    const t0 = Date.now()
    await closed
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(server.list()).toEqual([])
  })

  it('takes a notify line as a session waiting on Chad: recorded, nothing written back, no box', async () => {
    const onNotify = vi.fn()
    const { server } = await start({ onNotify })
    const notify = JSON.stringify({
      orbit: 1,
      provider: 'claude',
      event: 'notify',
      request: { session_id: 'abc-1', transcript_path: '/t/abc-1.jsonl', hook_event_name: 'Notification' },
    })
    expect(await fakeClient(notify).done).toBe('')
    expect(onNotify).toHaveBeenCalledWith({ sessionId: 'abc-1', transcriptPath: '/t/abc-1.jsonl' })
    expect(server.list()).toEqual([])
  })

  it('close hands every open request back to its app', async () => {
    const { server } = await start()
    const client = fakeClient(envelope('claude', request()))
    await until(() => server.list().length === 1)
    await server.close()
    expect(await client.done).toBe('')
    expect(server.list()).toEqual([])
  })

  it('does not take the socket from another Orbit answering there, and replaces a stale one', async () => {
    await start()
    const second = new ApprovalServer({ home: '/', drivenByOrbit: () => false, onChange: () => {}, log: () => {} })
    servers.push(second)
    expect(await second.listen(socketPath)).toBe(false)
    await servers[0]!.close()
    // A crash leaves the socket file behind with nothing answering: the next Orbit replaces it.
    const third = new ApprovalServer({ home: '/', drivenByOrbit: () => false, onChange: () => {}, log: () => {} })
    servers.push(third)
    mkdirSync(join(root, 'run'), { recursive: true })
    expect(await third.listen(socketPath)).toBe(true)
  })

  it('refuses a socket path too long for macOS', async () => {
    const log = vi.fn()
    const server = new ApprovalServer({ home: '/', drivenByOrbit: () => false, onChange: () => {}, log })
    expect(await server.listen(join(root, 'x'.repeat(120), 'a.sock'))).toBe(false)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('too long'))
  })
})

describe('the forwarder script with the server', () => {
  // Codex runs its hook commands in the user's own shell ($SHELL -lc), here with the user's startup files left out.
  it.each([
    ['zsh', ['/bin/zsh', '-f', '-l', '-c']],
    ['tcsh', ['/bin/tcsh', '-f', '-c']],
  ])('runs from Codex\'s hook command line in %s, a trust epoch after the tag ignored, and prints Orbit\'s answer', async (_name, shell) => {
    const { server, onChange } = await start()
    const command = `${forwarderCommand(socketPath, 'codex', { approve: 20 })} trust-0123abcd`
    const ran = viaShell(command, JSON.stringify(request()), shell)
    await heldFrom(onChange, ran)
    expect(server.list()).toHaveLength(1)
    expect(server.list()[0]).toMatchObject({ provider: 'codex' })
    server.answer(server.list()[0]!.id, 'deny')
    const { code, stdout } = await ran
    expect(code).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } } })
  })

  it('prints Orbit\'s answer as the hook output and exits 0', async () => {
    const { server, onChange } = await start()
    const run = forward('claude', 20, JSON.stringify(request(), null, 2))
    await heldFrom(onChange, run)
    expect(server.list()).toHaveLength(1)
    server.answer(server.list()[0]!.id, 'deny')
    const { code, stdout } = await run
    expect(code).toBe(0)
    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Denied from Orbit' } } })
  })

  it('prints nothing and exits 0 within its wait when nobody answers', async () => {
    // A stand-in that accepts and never answers, so the forwarder's own wait ends it.
    const { createServer } = await import('node:net')
    mkdirSync(join(root, 'run'), { recursive: true })
    const silent = createServer(() => {})
    await new Promise<void>((r) => silent.listen(socketPath, r))
    try {
      const { code, stdout, ms } = await forward('codex', 1, JSON.stringify(request()))
      expect(code).toBe(0)
      expect(stdout).toBe('')
      expect(ms).toBeGreaterThanOrEqual(900)
      expect(ms).toBeLessThan(3000)
    } finally {
      silent.close()
    }
  })

  it('prints nothing and exits 0 at once when Orbit is not running', async () => {
    const { code, stdout, ms } = await forward('claude', 30, JSON.stringify(request()))
    expect(code).toBe(0)
    expect(stdout).toBe('')
    expect(ms).toBeLessThan(2000)
  })

  it('prints nothing for bad arguments, input that is not JSON, or a reply that is not hook output', async () => {
    const { server } = await start()
    expect(await forward('gemini', 5, JSON.stringify(request()))).toMatchObject({ code: 0, stdout: '' })
    expect(await forward('claude', 0, JSON.stringify(request()))).toMatchObject({ code: 0, stdout: '' })
    expect(await forward('claude', 5, 'not json')).toMatchObject({ code: 0, stdout: '' })
    expect(server.list()).toEqual([])
    // A stand-in answering something else: the forwarder prints only hook output.
    await server.close()
    const { createServer } = await import('node:net')
    const liar = createServer((s) => s.end('rm -rf /\n'))
    await new Promise<void>((r) => liar.listen(socketPath, r))
    try {
      expect(await forward('claude', 5, JSON.stringify(request()))).toMatchObject({ code: 0, stdout: '' })
    } finally {
      liar.close()
    }
  })

  it('sends the provider and wait it was given, so Orbit holds the box exactly that long', async () => {
    const { server, onChange } = await start()
    const run = forward('codex', 7, JSON.stringify(request()))
    await heldFrom(onChange, run)
    expect(server.list()).toHaveLength(1)
    const [view] = server.list()
    expect(view!.provider).toBe('codex')
    expect(Date.parse(view!.expiresAt) - Date.parse(view!.at)).toBe(7000)
    server.answer(view!.id, 'allow')
    expect(JSON.parse((await run).stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
  })
})

describe('the forwarder\'s notify mode', () => {
  const NOTIFY = { session_id: '00000003-2160', transcript_path: '/Users/p/.claude/projects/-x/00000003-2160.jsonl', hook_event_name: 'Notification', notification_type: 'permission_prompt' }
  const signals = () => join(root, 'signals', 'claude')

  it('tells a running Orbit at once and leaves no marker', async () => {
    const onNotify = vi.fn()
    await start({ onNotify })
    const { code, stdout } = await forward('claude', signals(), JSON.stringify(NOTIFY), socketPath, 'notify')
    expect(code).toBe(0)
    expect(stdout).toBe('')
    await called(onNotify)
    expect(onNotify).toHaveBeenCalledWith({ sessionId: '00000003-2160', transcriptPath: NOTIFY.transcript_path })
    expect(existsSync(signals())).toBe(false)
  })

  it('with Orbit closed, leaves the marker Orbit reads at launch', async () => {
    const before = Date.now()
    const { code, stdout, ms } = await forward('claude', signals(), JSON.stringify(NOTIFY, null, 2), socketPath, 'notify')
    expect(code).toBe(0)
    expect(stdout).toBe('')
    expect(ms).toBeLessThan(3000)
    expect(readdirSync(signals())).toEqual(['00000003-2160.json'])
    const marker = JSON.parse(readFileSync(join(signals(), '00000003-2160.json'), 'utf8')) as { at: number }
    expect(marker).toEqual({ session_id: '00000003-2160', transcript_path: NOTIFY.transcript_path, at: expect.any(Number) })
    expect(marker.at).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000)
    expect(marker.at).toBeLessThanOrEqual(Date.now())
  })

  it('with Orbit closed, leaves the marker in a folder whose path needs quoting', async () => {
    const dir = join(root, "it's signals", 'claude')
    expect(await forward('claude', dir, JSON.stringify(NOTIFY), socketPath, 'notify')).toMatchObject({ code: 0, stdout: '' })
    expect(readdirSync(dir)).toEqual(['00000003-2160.json'])
  })

  it.each([
    ['garbage', 'not json at all'],
    ['empty', ''],
    ['a session id with path characters', JSON.stringify({ ...NOTIFY, session_id: '../../etc' })],
    ['no transcript path', JSON.stringify({ session_id: 'abc-123' })],
  ])('with %s stdin it exits 0 and writes nothing', async (_name, input) => {
    const { code, stdout } = await forward('claude', signals(), input, socketPath, 'notify')
    expect(code).toBe(0)
    expect(stdout).toBe('')
    expect(existsSync(signals()) ? readdirSync(signals()) : []).toEqual([])
  })
})
