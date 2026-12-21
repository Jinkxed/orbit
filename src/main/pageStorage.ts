import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow } from 'electron'
import { errorMessage } from '../shared/errors'
import { APP_ORIGIN } from './appScheme'
import { readLevelDb } from './leveldb'

/**
 * The file, in Electron's userData folder beside the storage it speaks for, that records each attempt to carry the
 * page's local storage to Orbit's scheme, one line each. Builds before the scheme loaded the page from a file: URL, and
 * local storage is kept per origin, so what the page kept there (prompt history, where a thread was left off, the
 * terminal's height, the board's host filter) would be lost with the move.
 */
export const carriedMarker = (userData: string): string => join(userData, 'Orbit page storage carried')

/** Launches that try the carry before it is given up: a failure that keeps repeating must not slow every launch. */
export const CARRY_ATTEMPTS = 3

/** How Chromium keys an entry of the file: origin's local storage: `_`, the origin, a NUL, then the entry's key. */
const FILE_ORIGIN_PREFIX = Buffer.from('_file://\u0000', 'latin1')

/** A string as Chromium stores one in local storage: a 1 then Latin-1, or a 0 then UTF-16LE. */
function storedString(bytes: Buffer): string | null {
  if (bytes[0] === 1) return bytes.subarray(1).toString('latin1')
  if (bytes[0] === 0 && bytes.length % 2 === 1) return bytes.subarray(1).toString('utf16le')
  return null
}

/**
 * The entries the file: origin's local storage holds, from the keys and values of Chromium's local storage database
 * (readLevelDb). With the file privileges fuse off, no page can read them any more: a file: page has an opaque origin.
 */
export function fileOriginEntries(db: ReadonlyMap<string, Buffer>): [string, string][] {
  const entries: [string, string][] = []
  for (const [id, value] of db) {
    const key = Buffer.from(id, 'latin1')
    if (!key.subarray(0, FILE_ORIGIN_PREFIX.length).equals(FILE_ORIGIN_PREFIX)) continue
    const name = storedString(key.subarray(FILE_ORIGIN_PREFIX.length))
    const text = storedString(value)
    if (name !== null && text !== null) entries.push([name, text])
  }
  return entries
}

/** A page main loads and runs a script in: a hidden window, in tests a fake. */
export interface StoragePage {
  load(url: string): Promise<void>
  run(script: string): Promise<unknown>
  close(): void
}

/** A script that writes `entries` the origin's local storage does not already hold, and returns how many it wrote. */
const writeStorage = (entries: readonly (readonly [string, string])[]): string =>
  `(() => { let n = 0; for (const [k, v] of ${JSON.stringify(entries)}) if (localStorage.getItem(k) === null) { localStorage.setItem(k, v); n++ } return n })()`

/**
 * Writes `entries` into the local storage of the origin `to` loads in (a file of Orbit's scheme with no script of its
 * own, so nothing of the app runs), keeping any key that origin already holds, and returns how many it wrote. The page
 * is closed however it ends.
 */
export async function writeLocalStorage(page: StoragePage, entries: readonly (readonly [string, string])[], to: string): Promise<number> {
  try {
    await page.load(to)
    const wrote = await page.run(writeStorage(entries))
    if (typeof wrote !== 'number') throw new Error('the copy returned no count')
    return wrote
  } finally {
    page.close()
  }
}

/**
 * A hidden, sandboxed window with no preload, on the default session (where the app's page keeps its storage). Each
 * call settles with the load or script it runs, or fails at once when the window's page process ends, so the carry
 * never waits on a page that is gone.
 */
export function hiddenStoragePage(): StoragePage {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
  const gone = new Promise<never>((_resolve, reject) => {
    win.webContents.once('render-process-gone', (_event, details) => reject(new Error(`its page process ended (${details.reason})`)))
    win.once('closed', () => reject(new Error('its window closed')))
  })
  gone.catch(() => {})
  return {
    load: (url) => Promise.race([win.webContents.loadURL(url), gone]),
    run: (script) => Promise.race([win.webContents.executeJavaScript(script) as Promise<unknown>, gone]),
    close: () => {
      if (!win.isDestroyed()) win.destroy()
    },
  }
}

/**
 * Carries the file: origin's local storage, read from Chromium's database in `userData` (fileOriginEntries), to Orbit's
 * scheme, where a hidden page on a stylesheet of the built page in `rendererDir` writes it (writeLocalStorage). Returns
 * how many entries it wrote; opens no page when there is nothing to carry. A database file it cannot read (LevelDB
 * compacting it away meanwhile, a format this reader does not know) is logged and fails the carry, so it is tried again
 * rather than writing an older value that file overrides, unless `lastAttempt`: then the rest is carried.
 */
export async function carryToAppScheme(
  rendererDir: string,
  userData: string,
  lastAttempt: boolean,
  log: (message: string) => void,
  page: () => StoragePage = hiddenStoragePage,
): Promise<number> {
  let skipped = 0
  const db = readLevelDb(join(userData, 'Local Storage', 'leveldb'), (name, err) => {
    skipped++
    log(`[orbit] a saved page file could not be read for the carry (${name}): ${errorMessage(err)}`)
  })
  if (skipped && !lastAttempt) throw new Error(`${skipped} saved page ${skipped === 1 ? 'file' : 'files'} could not be read`)
  const entries = fileOriginEntries(db)
  if (!entries.length) return 0
  const sheet = readdirSync(join(rendererDir, 'assets')).find((name) => name.endsWith('.css'))
  if (!sheet) throw new Error('the built page has no stylesheet to load')
  return writeLocalStorage(page(), entries, `${APP_ORIGIN}/assets/${encodeURIComponent(sheet)}`)
}

/**
 * Runs `carry` (carryToAppScheme, told whether this is its last attempt) unless `userData`'s marker says it was carried
 * or failed CARRY_ATTEMPTS times, and notes the attempt there. Never rejects: a carry that fails is logged and tried
 * again at the next launch, and the page loads either way.
 */
export async function carryOnce(userData: string, carry: (lastAttempt: boolean) => Promise<number>, log: (message: string) => void): Promise<void> {
  const marker = carriedMarker(userData)
  let lines: string[] = []
  try {
    lines = readFileSync(marker, 'utf8').split('\n')
  } catch {
    // No attempt yet.
  }
  const failures = lines.filter((line) => line.startsWith('failed')).length
  if (lines.some((line) => line.startsWith('carried')) || failures >= CARRY_ATTEMPTS) return
  const last = failures + 1 >= CARRY_ATTEMPTS
  let note: string
  try {
    const n = await carry(last)
    note = `carried ${n}`
    log(`[orbit] carried ${n} saved page ${n === 1 ? 'entry' : 'entries'} to Orbit's own scheme`)
  } catch (err) {
    note = `failed: ${errorMessage(err).replace(/\s+/g, ' ')}`
    log(`[orbit] the page's saved entries were not carried to Orbit's own scheme, ${last ? 'giving up' : 'trying again next launch'}: ${errorMessage(err)}`)
  }
  try {
    appendFileSync(marker, `${note} ${new Date().toISOString()}\n`)
  } catch (err) {
    log(`[orbit] the page storage carry was not recorded: ${errorMessage(err)}`)
  }
}
