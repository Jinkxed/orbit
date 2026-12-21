// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { CARRY_ATTEMPTS, carriedMarker, carryOnce, carryToAppScheme, fileOriginEntries, type StoragePage, writeLocalStorage } from '../../src/main/pageStorage'
import { batch, log } from './leveldbFiles'

/** A local storage as a page sees it. */
function storage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries))
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  }
}

/** A page that runs scripts against `local`, as the hidden window does once it loads a page of Orbit's scheme. */
function fakePage(local: ReturnType<typeof storage>, fail: { load?: boolean; run?: boolean } = {}) {
  const page: StoragePage & { closed: number; loads: string[] } = {
    closed: 0,
    loads: [],
    load: async (url) => {
      if (fail.load) throw new Error('ERR_FILE_NOT_FOUND')
      page.loads.push(url)
    },
    run: async (script) => {
      if (fail.run) throw new Error('its page process ended (crashed)')
      return runInNewContext(script, { localStorage: local })
    },
    close: () => void page.closed++,
  }
  return page
}

/** A local storage database key or value as Chromium writes one: 1 then Latin-1, or 0 then UTF-16LE. */
const latin1 = (s: string) => `\u0001${s}`
const utf16 = (s: string) => `\u0000${Buffer.from(s, 'utf16le').toString('latin1')}`
const fileKey = (k: string) => `_file://\u0000${latin1(k)}`

describe('the file: origin’s entries in Chromium’s local storage database', () => {
  it('decodes keys and values in both encodings, and leaves out every other origin and record', () => {
    const db = new Map(
      Object.entries({
        VERSION: '1',
        'META:file://': 'x',
        'METAACCESS:file://': 'x',
        [fileKey('orbit.terminal.height')]: latin1('312'),
        [fileKey('orbit.composer.sent')]: utf16('["résumé", "日本語", "🚀"]'),
        [`_file://\u0000${utf16('ключ')}`]: latin1('v'),
        '_https://example.com\u0000\u0001other': latin1('not ours'),
        [fileKey('broken')]: '\u0002?',
      }).map(([k, v]) => [k, Buffer.from(v, 'latin1')]),
    )
    expect(fileOriginEntries(db)).toEqual([
      ['orbit.terminal.height', '312'],
      ['orbit.composer.sent', '["résumé", "日本語", "🚀"]'],
      ['ключ', 'v'],
    ])
  })
})

describe('writing the entries on Orbit’s scheme', () => {
  it('writes what the origin lacks, keeps what it holds, and closes the page', async () => {
    const local = storage({ a: 'new' })
    const page = fakePage(local)
    const entries: [string, string][] = [['a', 'old'], ['b', 'old b'], ['quote "and" \u2028 line', 'v\u2029']]
    expect(await writeLocalStorage(page, entries, 'orbit-app://orbit/assets/index-abc.css')).toBe(2)
    expect(Object.fromEntries(local.map)).toEqual({ a: 'new', b: 'old b', 'quote "and" \u2028 line': 'v\u2029' })
    expect(page.loads).toEqual(['orbit-app://orbit/assets/index-abc.css'])
    expect(page.closed).toBe(1)
  })

  it('closes the page when its load or script fails, and rejects with why', async () => {
    const failedLoad = fakePage(storage(), { load: true })
    await expect(writeLocalStorage(failedLoad, [['a', '1']], 'orbit-app://orbit/x.css')).rejects.toThrow('ERR_FILE_NOT_FOUND')
    expect(failedLoad.closed).toBe(1)
    const crashed = fakePage(storage(), { run: true })
    await expect(writeLocalStorage(crashed, [['a', '1']], 'orbit-app://orbit/x.css')).rejects.toThrow('page process ended')
    expect(crashed.closed).toBe(1)
  })
})

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
function folders(logRecords: Buffer[] | null) {
  const base = mkdtempSync(join(tmpdir(), 'orbit-carry-'))
  dirs.push(base)
  mkdirSync(join(base, 'renderer', 'assets'), { recursive: true })
  writeFileSync(join(base, 'renderer', 'assets', 'index-abc.js'), '')
  writeFileSync(join(base, 'renderer', 'assets', 'index-abc.css'), '')
  const storageDir = join(base, 'Local Storage', 'leveldb')
  if (logRecords) {
    mkdirSync(storageDir, { recursive: true })
    writeFileSync(join(storageDir, '000003.log'), log(logRecords))
  }
  return { renderer: join(base, 'renderer'), userData: base }
}

describe('carrying the page’s local storage to Orbit’s scheme', () => {
  it('reads the old origin’s entries from disk and writes them on a stylesheet of the built page', async () => {
    const { renderer, userData } = folders([
      batch(1, [[fileKey('orbit.board.host'), latin1('codex')], [fileKey('orbit.tmp'), latin1('x')], ['VERSION', '1']]),
      batch(4, [[fileKey('orbit.tmp'), null], [fileKey('orbit.terminal.height'), latin1('280')]]),
    ])
    const local = storage({ 'orbit.board.host': 'claude' })
    const page = fakePage(local)
    expect(await carryToAppScheme(renderer, userData, false, vi.fn(), () => page)).toBe(1)
    expect(page.loads).toEqual(['orbit-app://orbit/assets/index-abc.css'])
    expect(Object.fromEntries(local.map)).toEqual({ 'orbit.board.host': 'claude', 'orbit.terminal.height': '280' })
  })

  it('opens no page when there is nothing to carry', async () => {
    const page = vi.fn(() => fakePage(storage()))
    for (const empty of [folders(null), folders([batch(1, [['VERSION', '1']])])]) {
      expect(await carryToAppScheme(empty.renderer, empty.userData, false, vi.fn(), page)).toBe(0)
    }
    expect(page).not.toHaveBeenCalled()
  })

  it('fails on a storage file it cannot read, so it is tried again, and carries the rest only on its last attempt', async () => {
    const { renderer, userData } = folders([batch(1, [[fileKey('orbit.terminal.height'), latin1('280')]])])
    writeFileSync(join(userData, 'Local Storage', 'leveldb', '000005.ldb'), 'not a table')
    const local = storage()
    const log = vi.fn()
    const page = vi.fn(() => fakePage(local))
    await expect(carryToAppScheme(renderer, userData, false, log, page)).rejects.toThrow('1 saved page file could not be read')
    expect(page).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('[orbit] a saved page file could not be read for the carry (000005.ldb): leveldb: not a table')
    expect(await carryToAppScheme(renderer, userData, true, log, page)).toBe(1)
    expect(local.map.get('orbit.terminal.height')).toBe('280')
  })

  it('carries once, noting it beside the profile, and never rejects', async () => {
    const { userData } = folders(null)
    const log = vi.fn()
    const carry = vi.fn(async () => 4)
    await carryOnce(userData, carry, log)
    await carryOnce(userData, carry, log)
    expect(carry).toHaveBeenCalledTimes(1)
    expect(readFileSync(carriedMarker(userData), 'utf8')).toMatch(/^carried 4 \S+\n$/)
    expect(log).toHaveBeenCalledWith("[orbit] carried 4 saved page entries to Orbit's own scheme")
  })

  it('tries again after a failure, and gives up after the last attempt so a failure that repeats stops costing launches', async () => {
    const { userData } = folders(null)
    const log = vi.fn()
    const failing = vi.fn(async () => Promise.reject(new Error('its window\nclosed')))
    for (let i = 0; i < CARRY_ATTEMPTS + 2; i++) await expect(carryOnce(userData, failing, log)).resolves.toBeUndefined()
    // Only the last attempt is told it is the last.
    expect(failing.mock.calls).toEqual([...Array(CARRY_ATTEMPTS - 1).fill([false]), [true]])
    expect(log.mock.calls.map(([m]) => (m as string).includes('trying again next launch'))).toEqual([...Array(CARRY_ATTEMPTS - 1).fill(true), false])
    expect(log.mock.calls.at(-1)![0]).toContain('giving up: its window')
    expect(readFileSync(carriedMarker(userData), 'utf8').trimEnd().split('\n')).toHaveLength(CARRY_ATTEMPTS)
    expect(existsSync(carriedMarker(userData))).toBe(true)

    // A failure, then a success: done, never tried again.
    const other = folders(null).userData
    const flaky = vi.fn().mockRejectedValueOnce(new Error('its page process ended (crashed)')).mockResolvedValue(2)
    for (let i = 0; i < 4; i++) await carryOnce(other, flaky, vi.fn())
    expect(flaky.mock.calls).toEqual([[false], [false]])
  })
})
