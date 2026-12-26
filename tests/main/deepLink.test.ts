// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeepLinks, linkInArgv, resolveLink, type DeepLinkDeps, type LinkWindow } from '../../src/main/deepLink'
import { parseOrbitUrl } from '../../src/shared/orbitLinks'
import { dbPath } from '../../src/main/paths'
import { openDb } from '../../src/main/store/db'
import { upsertExternalSession } from '../../src/main/store/external'
import { createRun } from '../../src/main/store/runs'
import { NAVIGATE_CHANNEL, settingsPlace } from '../../src/shared/navigate'
import type { Provider } from '../../src/shared/types'

const CLAUDE_REF = '00000003-0000-4000-8000-000000000001'
const CODEX_REF = '00000000-0000-7000-8000-000000000107'
const GEMINI_REF = '00000001-0000-4000-8000-0000000000d1'

describe('parseOrbitUrl', () => {
  it('reads a Claude, a Codex and a Gemini session link', () => {
    expect(parseOrbitUrl(`orbit://session/claude/${CLAUDE_REF}`)).toEqual({ provider: 'claude', ref: CLAUDE_REF })
    expect(parseOrbitUrl(`orbit://session/codex/${CODEX_REF}`)).toEqual({ provider: 'codex', ref: CODEX_REF })
    expect(parseOrbitUrl(`orbit://session/gemini/${GEMINI_REF}`)).toEqual({ provider: 'gemini', ref: GEMINI_REF })
    // The scheme is case-insensitive, as URL schemes are.
    expect(parseOrbitUrl(`ORBIT://session/codex/${CODEX_REF}`)).toEqual({ provider: 'codex', ref: CODEX_REF })
  })

  it('refuses a provider Orbit does not drive', () => {
    expect(parseOrbitUrl(`orbit://session/cursor/${CLAUDE_REF}`)).toBeNull()
    expect(parseOrbitUrl(`orbit://session/Claude/${CLAUDE_REF}`)).toBeNull()
  })

  it('refuses a ref that is not a plain session id', () => {
    for (const ref of ['', 'a%2Fb', '..', 'has space', 'semi;colon', 'x'.repeat(129), 'dot.ted']) {
      expect(parseOrbitUrl(`orbit://session/claude/${ref}`), ref).toBeNull()
    }
  })

  it('refuses a missing or extra path segment', () => {
    expect(parseOrbitUrl('orbit://session/claude')).toBeNull()
    expect(parseOrbitUrl('orbit://session/claude/')).toBeNull()
    expect(parseOrbitUrl(`orbit://session/claude/${CLAUDE_REF}/`)).toBeNull()
    expect(parseOrbitUrl(`orbit://session/claude/${CLAUDE_REF}/more`)).toBeNull()
    expect(parseOrbitUrl(`orbit://session//claude/${CLAUDE_REF}`)).toBeNull()
  })

  it('refuses another scheme, host, port, user, query or hash', () => {
    expect(parseOrbitUrl(`https://session/claude/${CLAUDE_REF}`)).toBeNull()
    expect(parseOrbitUrl(`orbit-dev://session/claude/${CLAUDE_REF}`)).toBeNull()
    expect(parseOrbitUrl(`orbit://task/claude/${CLAUDE_REF}`)).toBeNull()
    expect(parseOrbitUrl(`orbit://Session/claude/${CLAUDE_REF}`)).toBeNull()
    expect(parseOrbitUrl(`orbit://session:80/claude/${CLAUDE_REF}`)).toBeNull()
    expect(parseOrbitUrl(`orbit://user@session/claude/${CLAUDE_REF}`)).toBeNull()
    expect(parseOrbitUrl(`orbit://session/claude/${CLAUDE_REF}?x=1`)).toBeNull()
    expect(parseOrbitUrl(`orbit://session/claude/${CLAUDE_REF}#top`)).toBeNull()
    expect(parseOrbitUrl(`orbit:session/claude/${CLAUDE_REF}`)).toBeNull()
    expect(parseOrbitUrl('not a url')).toBeNull()
  })
})

describe('resolveLink', () => {
  let root: string
  let db: DatabaseSync
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-deeplink-'))
    process.env['ORBIT_HOME'] = root
    db = openDb(dbPath())
  })
  afterEach(() => {
    db.close()
    delete process.env['ORBIT_HOME']
    rmSync(root, { recursive: true, force: true })
  })

  const listOutside = (provider: Provider, nativeRef: string) =>
    upsertExternalSession(db, { provider, nativeRef, folder: '/Users/placeholder/work', title: 'Listed', firstMessage: 'Placeholder ask', lastActivityAt: 1_000 }).id
  const runOn = (provider: Provider, nativeRef: string, startedAt: number) => {
    const run = createRun(db, {
      instruction: 'Placeholder ask',
      provider,
      model: 'placeholder-model',
      effort: null,
      permissionProfile: 'auto',
      folder: '/Users/placeholder/work',
      nativeRef,
    })
    db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(startedAt, run.id)
    return run.id
  }

  it('names the outside row when Orbit lists one, even with runs on the same ref', () => {
    runOn('claude', CLAUDE_REF, 5_000)
    const id = listOutside('claude', CLAUDE_REF)
    expect(resolveLink(db, { provider: 'claude', ref: CLAUDE_REF })).toEqual({ type: 'outside', id })
  })

  it('names the newest run on the ref when no outside row lists it', () => {
    runOn('codex', CODEX_REF, 1_000)
    const newest = runOn('codex', CODEX_REF, 9_000)
    runOn('codex', CODEX_REF, 4_000)
    expect(resolveLink(db, { provider: 'codex', ref: CODEX_REF })).toEqual({ type: 'run', id: newest })
  })

  it('matches the provider as well as the ref, and names nothing for an unknown ref', () => {
    listOutside('claude', CLAUDE_REF)
    expect(resolveLink(db, { provider: 'codex', ref: CLAUDE_REF })).toBeNull()
    expect(resolveLink(db, { provider: 'claude', ref: CODEX_REF })).toBeNull()
  })
})

/** A window recording what it was sent and done to. */
function fakeWindow(minimized = false) {
  const sent: unknown[][] = []
  const calls: string[] = []
  const win: LinkWindow = {
    isMinimized: () => minimized,
    restore: () => void calls.push('restore'),
    focus: () => void calls.push('focus'),
    webContents: { send: (...args) => void sent.push(args) },
  }
  return { win, sent, calls }
}

function linkDeps(over: Partial<DeepLinkDeps> = {}) {
  const log = vi.fn<(message: string) => void>()
  const deps: DeepLinkDeps = {
    resolve: (link) => (link.ref === CLAUDE_REF ? { type: 'outside', id: 'o1' } : link.ref === CODEX_REF ? { type: 'run', id: 'r1' } : null),
    window: () => null,
    createWindow: () => {
      throw new Error('no window expected')
    },
    log,
    ...over,
  }
  return { deps, log }
}

describe('DeepLinks', () => {
  it('restores and focuses a minimized window, tells it a link arrived, and hands the session key over once', () => {
    const w = fakeWindow(true)
    const { deps, log } = linkDeps({ window: () => w.win })
    const links = new DeepLinks()
    links.ready(deps)
    links.open(`orbit://session/codex/${CODEX_REF}`)
    expect(w.sent).toEqual([[NAVIGATE_CHANNEL]])
    expect(w.calls).toEqual(['restore', 'focus'])
    expect(links.take()).toBe('run:r1')
    expect(links.take()).toBeNull()
    expect(log).not.toHaveBeenCalled()
  })

  it('holds a link that launches Orbit before ready, opens a window at ready, and keeps the key until the page takes it', () => {
    const w = fakeWindow()
    const createWindow = vi.fn(() => w.win)
    const { deps } = linkDeps({ createWindow })
    const links = new DeepLinks()
    links.open(`orbit://session/claude/${CLAUDE_REF}`)
    expect(createWindow).not.toHaveBeenCalled()
    expect(links.take()).toBeNull()
    links.ready(deps)
    expect(createWindow).toHaveBeenCalledTimes(1)
    expect(w.calls).toEqual(['focus'])
    // The new page is still loading and missed the arrival; the key waits for it to take once its first load is in.
    expect(links.take()).toBe('outside:o1')
    expect(links.take()).toBeNull()
  })

  it('show brings the window forward without a link (a second launch), opens one when none is, and waits for ready', () => {
    const links = new DeepLinks()
    expect(links.show()).toBeNull()
    const w = fakeWindow(true)
    links.ready(linkDeps({ window: () => w.win }).deps)
    expect(links.show()).toBe(w.win)
    expect(w.calls).toEqual(['restore', 'focus'])
    expect(w.sent).toEqual([])
    expect(links.take()).toBeNull()
    const fresh = fakeWindow()
    const createWindow = vi.fn(() => fresh.win)
    const none = new DeepLinks()
    none.ready(linkDeps({ createWindow }).deps)
    expect(none.show()).toBe(fresh.win)
    expect(createWindow).toHaveBeenCalledTimes(1)
    expect(fresh.calls).toEqual(['focus'])
  })

  it('showPlace brings the window forward and leaves the place for the page to take, opening a window when none is', () => {
    const w = fakeWindow(true)
    const links = new DeepLinks()
    // Before ready (the database is not open): nothing opens and nothing waits.
    links.showPlace(settingsPlace('releases'))
    expect(links.take()).toBeNull()
    links.ready(linkDeps({ window: () => w.win }).deps)
    links.showPlace(settingsPlace('releases'))
    expect(w.calls).toEqual(['restore', 'focus'])
    expect(w.sent).toEqual([[NAVIGATE_CHANNEL]])
    expect(links.take()).toBe(settingsPlace('releases'))
    expect(links.take()).toBeNull()
    // A session by its key, as the menu bar's Needs you items open theirs; a newer place replaces one not yet taken.
    links.showPlace(settingsPlace('releases'))
    links.showPlace('run:r1')
    expect(links.take()).toBe('run:r1')
    // With no window open (closed, Orbit still running): one opens, and its page takes the place once loaded.
    const fresh = fakeWindow()
    const createWindow = vi.fn(() => fresh.win)
    const none = new DeepLinks()
    none.ready(linkDeps({ createWindow }).deps)
    none.showPlace(settingsPlace('releases'))
    expect(createWindow).toHaveBeenCalledTimes(1)
    expect(none.take()).toBe(settingsPlace('releases'))
    // Once closed (quitting), it opens nothing.
    none.close()
    none.showPlace('outside:o1')
    expect(createWindow).toHaveBeenCalledTimes(1)
    expect(none.take()).toBeNull()
  })

  it('keeps only the newest link while the page has not taken one', () => {
    const w = fakeWindow()
    const { deps } = linkDeps({ window: () => w.win })
    const links = new DeepLinks()
    links.ready(deps)
    links.open(`orbit://session/codex/${CODEX_REF}`)
    links.open(`orbit://session/claude/${CLAUDE_REF}`)
    expect(w.sent).toEqual([[NAVIGATE_CHANNEL], [NAVIGATE_CHANNEL]])
    expect(links.take()).toBe('outside:o1')
    expect(links.take()).toBeNull()
  })

  it('ignores and logs a link Orbit lists no session for, without opening a window, throwing, or displacing a waiting link', () => {
    const w = fakeWindow()
    const createWindow = vi.fn(() => w.win)
    const { deps, log } = linkDeps({ createWindow })
    const links = new DeepLinks()
    links.ready(deps)
    expect(() => links.open('orbit://session/claude/unknown-ref')).not.toThrow()
    expect(log).toHaveBeenCalledWith('[orbit] ignored link orbit://session/claude/unknown-ref: Orbit lists no claude session unknown-ref')
    expect(createWindow).not.toHaveBeenCalled()
    expect(links.take()).toBeNull()
    links.open(`orbit://session/codex/${CODEX_REF}`)
    links.open('orbit://session/claude/unknown-ref')
    expect(links.take()).toBe('run:r1')
  })

  it("follow opens a message's link like one from outside, and throws why instead of logging when it cannot", () => {
    const w = fakeWindow()
    const { deps, log } = linkDeps({ window: () => w.win })
    const links = new DeepLinks()
    expect(() => links.follow(`orbit://session/codex/${CODEX_REF}`)).toThrow('Orbit is not ready to open sessions yet')
    links.ready(deps)
    links.follow(`orbit://session/codex/${CODEX_REF}`)
    expect(w.sent).toEqual([[NAVIGATE_CHANNEL]])
    expect(links.take()).toBe('run:r1')
    expect(() => links.follow('orbit://session/claude/unknown-ref')).toThrow('Orbit lists no claude session unknown-ref')
    expect(() => links.follow('orbit://session/cursor/abc')).toThrow('not orbit://session/')
    expect(w.sent).toEqual([[NAVIGATE_CHANNEL]])
    expect(links.take()).toBeNull()
    expect(log).not.toHaveBeenCalled()
  })

  it('queues a canonical object link before ready and follows object links without resolving a session', () => {
    const w = fakeWindow()
    const resolve = vi.fn(() => null)
    const { deps, log } = linkDeps({ window: () => w.win, resolve })
    const links = new DeepLinks()
    links.open(' ORBIT://task/local-task ')
    expect(links.take()).toBeNull()
    links.ready(deps)
    expect(links.take()).toBe('orbit://task/local-task')
    for (const kind of ['site', 'agent', 'group', 'meeting', 'shift', 'reminder']) {
      links.follow(`ORBIT://${kind}/local-object`)
      expect(links.take()).toBe(`orbit://${kind}/local-object`)
    }
    expect(resolve).not.toHaveBeenCalled()
    expect(w.sent).toEqual(Array.from({ length: 7 }, () => [NAVIGATE_CHANNEL]))
    expect(log).not.toHaveBeenCalled()
  })

  it('keeps a pending object when an unsupported or malformed object link arrives', () => {
    const w = fakeWindow()
    const { deps, log } = linkDeps({ window: () => w.win })
    const links = new DeepLinks()
    links.ready(deps)
    links.open('orbit://agent/local-agent')
    for (const url of ['orbit://project/deferred', 'orbit://unknown/id', 'orbit://site/id?bad=1']) links.open(url)
    expect(w.sent).toEqual([[NAVIGATE_CHANNEL]])
    expect(log).toHaveBeenCalledTimes(3)
    expect(links.take()).toBe('orbit://agent/local-agent')
  })

  it('ignores and logs a malformed link', () => {
    const { deps, log } = linkDeps()
    const links = new DeepLinks()
    links.ready(deps)
    links.open('orbit://session/cursor/abc')
    expect(log).toHaveBeenCalledWith('[orbit] ignored link orbit://session/cursor/abc: not orbit://session/<provider>/<session id> or a supported Orbit object')
    expect(links.take()).toBeNull()
  })

  it('logs instead of throwing when resolving or opening the window fails', () => {
    const { deps, log } = linkDeps({
      resolve: () => {
        throw new Error('database is closed')
      },
    })
    const links = new DeepLinks()
    links.ready(deps)
    expect(() => links.open(`orbit://session/claude/${CLAUDE_REF}`)).not.toThrow()
    expect(log).toHaveBeenCalledWith(`[orbit] could not open link orbit://session/claude/${CLAUDE_REF}: database is closed`)
    expect(links.take()).toBeNull()

    const failing = linkDeps({
      createWindow: () => {
        throw new Error('no window opened')
      },
    })
    const other = new DeepLinks()
    other.ready(failing.deps)
    expect(() => other.open(`orbit://session/codex/${CODEX_REF}`)).not.toThrow()
    expect(failing.log).toHaveBeenCalledWith(`[orbit] could not open link orbit://session/codex/${CODEX_REF}: no window opened`)
  })
  it('opens no window once closed (Orbit quitting): links and show do nothing, and links held for ready are dropped', () => {
    const w = fakeWindow()
    const createWindow = vi.fn(() => w.win)
    const window = vi.fn(() => w.win)
    const links = new DeepLinks()
    links.ready(linkDeps({ window, createWindow }).deps)
    links.close()
    links.open(`orbit://session/codex/${CODEX_REF}`)
    expect(links.show()).toBeNull()
    expect(window).not.toHaveBeenCalled()
    expect(createWindow).not.toHaveBeenCalled()
    expect(w.calls).toEqual([])
    expect(w.sent).toEqual([])
    expect(links.take()).toBeNull()

    // Closed before ready: a link held for ready never opens, and a later ready arms nothing.
    const early = new DeepLinks()
    early.open(`orbit://session/claude/${CLAUDE_REF}`)
    early.close()
    early.ready(linkDeps({ window, createWindow }).deps)
    early.open(`orbit://session/codex/${CODEX_REF}`)
    expect(early.show()).toBeNull()
    expect(window).not.toHaveBeenCalled()
    expect(createWindow).not.toHaveBeenCalled()
    expect(early.take()).toBeNull()
  })
})

describe('linkInArgv', () => {
  it('finds the orbit:// link a second launch was given', () => {
    expect(linkInArgv(['/Applications/Orbit.app/Contents/MacOS/Orbit', '--flag', 'orbit://session/claude/abc'])).toBe('orbit://session/claude/abc')
  })

  it('is null when the launch carried none', () => {
    expect(linkInArgv(['/Applications/Orbit.app/Contents/MacOS/Orbit', 'https://example.com', 'orbital'])).toBeNull()
    expect(linkInArgv([])).toBeNull()
    expect(linkInArgv(['--flag', 'ORBIT://meeting/example'])).toBe('ORBIT://meeting/example')
  })
})
