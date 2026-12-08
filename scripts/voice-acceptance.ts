/**
 * Voice acceptance: launches the BUILT app (run `pnpm build` first) through Playwright with a spoken WAV file as the
 * microphone (Chromium's fake capture device), against a fresh temp ORBIT_HOME, and checks both engines for real:
 *
 *   codex   live voice on a Codex session: the spoken request is handed to Codex, which works in the session folder,
 *           and the thread shows the request as Chad's message followed by Codex's answer.
 *   claude  turn by turn on a Claude session: on-device transcription sends the spoken reply, Claude answers, and
 *           Orbit speaks the answer.
 *   board   a new-session box on the board, by voice: the spoken request starts the session on the picked Codex
 *           model, its thread opens with live voice on, and Orbit still quits promptly with live voice on.
 *   settings  the Settings page's Voice section.
 *
 *   pnpm acceptance:voice                 every step
 *   pnpm acceptance:voice claude          only these steps
 *
 * Speech is made with `say`. Screenshots land in docs/superpowers/plans/acceptance-shots/voice-*.png. It never
 * touches Orbit's real data root and archives the Codex threads it creates.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'
import type { ElectronApplication, Page } from 'playwright'
import { DatabaseSync } from 'node:sqlite'
// Explicit .ts extensions: this script runs under Node's type stripping, which resolves no others.
import { codexBinPath } from '../src/main/providers/codex/binary.ts'
import { JsonRpcClient } from '../src/main/providers/jsonrpc.ts'
import { withDeadline } from '../src/main/timeout.ts'
import { errorMessage } from '../src/shared/errors.ts'
import { seedPreferredAgent } from './acceptance-home.ts'
import type { OrbitBridge } from '../src/shared/types.ts'

declare global {
  interface Window {
    orbit: OrbitBridge
  }
}

const REPO = resolve(import.meta.dirname, '..')
const SHOTS = join(REPO, 'docs/superpowers/plans/acceptance-shots')
const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-voice-')))
const STEPS = process.argv.slice(2).length ? process.argv.slice(2) : ['codex', 'claude', 'board', 'settings']
seedPreferredAgent(HOME)

/** A WAV of `text` spoken by `say`, with 2 s of quiet before and 120 s after, so the looping fake device says it once. */
function spokenWav(name: string, text: string): string {
  const raw = join(HOME, `${name}.raw.wav`)
  execFileSync('say', ['-o', raw, '--data-format=LEI16@24000', text])
  const wav = readFileSync(raw)
  const dataAt = wav.indexOf('data') + 8
  const pcm = wav.subarray(dataAt)
  const quiet = (s: number) => Buffer.alloc(24000 * 2 * s)
  const body = Buffer.concat([quiet(2), pcm, quiet(120)])
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + body.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(24000, 24)
  header.writeUInt32LE(48000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(body.length, 40)
  const out = join(HOME, `${name}.wav`)
  writeFileSync(out, Buffer.concat([header, body]))
  return out
}

/**
 * The environment of a launch: this one minus Orbit's own variables, with the temp home and the outside-session watcher
 * off, so the app never lists the machine's real sessions into this home (as scripts/acceptance.ts does).
 */
function isolatedEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('ORBIT_') && k !== 'ELECTRON_RENDERER_URL') env[k] = v
  }
  return { ...env, ORBIT_HOME: HOME, ORBIT_OUTSIDE_WATCH: '0' }
}

async function launch(micWav: string): Promise<{ app: ElectronApplication; page: Page; log: string[] }> {
  const log: string[] = []
  const app = await electron.launch({
    // --no-sandbox only so the fake capture device may read the WAV file (Chromium's sandbox refuses it otherwise).
    args: [REPO, '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${micWav}`],
    cwd: REPO,
    env: isolatedEnv(),
  })
  for (const s of [app.process().stdout, app.process().stderr]) s?.on('data', (b: Buffer) => log.push(...b.toString().split('\n').filter((l) => l.trim())))
  const page = await app.firstWindow()
  currentPage = page
  seenLines.length = 0
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.waitForSelector('[role="tablist"][aria-label="Navigation"]')
  // The tabs show before main's launch has finished; a step starts from a finished one.
  await page.evaluate(() => window.orbit.launched())
  page.on('console', (m) => log.push(`[renderer ${m.type()}] ${m.text()}`))
  return { app, page, log }
}

async function shot(page: Page, name: string): Promise<string> {
  mkdirSync(SHOTS, { recursive: true })
  const path = join(SHOTS, `voice-${name}.png`)
  await page.screenshot({ path, timeout: 10_000 })
  return path
}

/** Whether `promise` settles within `ms`; it is left running when it does not. */
const within = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
  withDeadline(promise, ms, 'timed out').then(
    () => true,
    () => false,
  )

/** Every distinct voice status line seen while waiting, for the evidence. */
const seenLines: string[] = []

/** Polls `check` every half second until it returns a value, or throws `what` after `ms`. */
async function until<T>(what: string, ms: number, check: () => Promise<T | null | undefined | false>): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    if (currentPage) {
      const l = await voiceLine(currentPage)
      if (l && seenLines.at(-1) !== l) seenLines.push(l)
    }
    const v = await check()
    if (v) return v
    if (Date.now() > end) throw new Error(`Timed out: ${what}`)
    await new Promise((r) => setTimeout(r, 500))
  }
}

interface ThreadText {
  working: boolean
  text: string
}

/** The thread of a run as the renderer sees it: working, and every message's text joined. */
const threadText = (page: Page, runId: string): Promise<ThreadText> =>
  page.evaluate(async (id) => {
    const t = (await window.orbit.sessions.thread({ type: 'run', id })) as unknown as { working: boolean }
    return { working: t.working, text: JSON.stringify(t) }
  }, runId)

/** Starts a session through the bridge, waits for its first turn to end, and opens its thread view. */
async function startSession(page: Page, provider: 'codex' | 'claude', model: string, folder: string, text: string): Promise<string> {
  const run = await page.evaluate(
    (input) => window.orbit.sessions.start(input),
    { provider, model, effort: null, fast: false, folder, permissionProfile: 'auto' as const, text },
  )
  await until(`${provider} first turn`, 180_000, async () => {
    const t = await threadText(page, run.id)
    return !t.working && t.text.includes('assistant')
  })
  // Orbit reopens the view last shown; the session's card is on the board.
  const back = page.getByRole('button', { name: 'Home', exact: true })
  if (await back.isVisible()) await back.click()
  await page.getByRole('button', { name: `Open ${text}` }).first().click()
  await voiceButton(page).waitFor()
  return run.id
}

/** The composer's mic button. */
const voiceButton = (page: Page) => page.getByRole('button', { name: 'Voice', exact: true })

/** The quiet line under the composer while voice is on. */
const voiceLine = (page: Page) =>
  page
    .getByRole('status')
    .filter({ hasText: /Live voice|Turn by turn|Voice ·/ })
    .first()
    .innerText({ timeout: 500 })
    .catch(() => '')

let currentPage: Page | null = null

const results: { step: string; ok: boolean; evidence: string[] }[] = []

let currentStep = ''

async function step(name: string, fn: (ev: string[]) => Promise<void>): Promise<void> {
  if (!STEPS.includes(name)) return
  currentStep = name
  const ev: string[] = []
  try {
    await fn(ev)
    results.push({ step: name, ok: true, evidence: ev })
  } catch (err) {
    ev.push(`FAILED: ${errorMessage(err)}`)
    results.push({ step: name, ok: false, evidence: ev })
  }
  console.log(`[voice] ${name}: ${results.at(-1)!.ok ? 'ok' : 'FAILED'}\n  ${ev.join('\n  ')}`)
}

/** A fresh folder per step, so each session gets its own board card. Three text files and one image. */
function workFolder(name: string): string {
  const dir = join(HOME, name)
  mkdirSync(dir)
  for (const f of ['alpha.txt', 'beta.txt', 'gamma.txt']) writeFileSync(join(dir, f), `${f}\n`)
  writeFileSync(join(dir, 'photo.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  return dir
}

await step('codex', async (ev) => {
  const mic = spokenWav('codex', 'Please have Codex list the files in this folder and tell me how many text files there are.')
  const { app, page, log } = await launch(mic)
  try {
    const runId = await startSession(page, 'codex', 'gpt-6.1-terra', workFolder('codex'), 'Codex voice check: say ready.')
    await voiceButton(page).click()
    const line = await until('live voice line', 30_000, async () => {
      const l = await voiceLine(page)
      return /Live voice/.test(l) && l
    })
    ev.push(`Status line once on: ${JSON.stringify(line)}`)
    const t = await until('the delegated Codex turn in the thread', 180_000, async () => {
      const t = await threadText(page, runId)
      return !t.working && t.text.includes('list the files in this folder') && /alpha\.txt/.test(t.text) && t
    }).catch(async (err: unknown) => {
      // No request in the thread at all: the voice answered but never handed it to Codex (the realtime model's choice),
      // which is not Orbit losing a delegated turn.
      const now = await threadText(page, runId)
      if (!/list the files/i.test(now.text)) {
        throw new Error(`The live voice never handed the request to Codex (no delegated turn in the thread): ${errorMessage(err)}`)
      }
      throw err
    })
    // Live transcription varies in case and spacing ("codex", "folder ,"), so the request is matched loosely.
    ev.push(`Thread has the spoken request: ${/please have codex list the files/i.test(t.text)}`)
    ev.push(`Codex's answer counts three text files: ${/three|\b3\b/i.test(t.text)}`)
    ev.push(`Thread has no delegation wrapper: ${!t.text.includes('realtime_delegation')}`)
    ev.push(`Screenshot: ${await shot(page, 'codex-live')}`)
    await voiceButton(page).click()
    ev.push(`After ending voice the button is not pressed: ${(await voiceButton(page).getAttribute('aria-pressed')) === 'false'}`)
  } finally {
    ev.push(`Last view: ${await page.screenshot({ path: join(HOME, `${currentStep}-last.png`) }).then(() => join(HOME, `${currentStep}-last.png`), () => 'none')}`)
    ev.push(`Voice lines seen: ${JSON.stringify(seenLines)}`)
    ev.push(...log.filter((l) => /voice|realtime|error/i.test(l)).slice(-15).map((l) => `log: ${l}`))
    await app.close()
  }
})

await step('claude', async (ev) => {
  const mic = spokenWav('claude', 'Reply with just the word banana, nothing else.')
  const { app, page, log } = await launch(mic)
  try {
    const runId = await startSession(page, 'claude', 'claude-haiku-5-5', workFolder('claude'), 'Claude voice check: say ready.')
    await page.evaluate(() => {
      // Record what Orbit speaks; the speech still plays.
      const w = window as unknown as { spoken: string[] }
      w.spoken = []
      const speak = speechSynthesis.speak.bind(speechSynthesis)
      speechSynthesis.speak = (u: SpeechSynthesisUtterance) => {
        w.spoken.push(u.text)
        speak(u)
      }
    })
    await voiceButton(page).click()
    const line = await until('turn by turn line', 30_000, async () => {
      const l = await voiceLine(page)
      return /Turn by turn/.test(l) && l
    })
    ev.push(`Status line once on: ${JSON.stringify(line)}`)
    const t = await until('the spoken reply and Claude answer', 120_000, async () => {
      const t = await threadText(page, runId)
      return !t.working && /banana/i.test(t.text) && /word banana/i.test(t.text) && t
    })
    ev.push(`Thread has the transcribed reply: ${/Reply with just the word banana/i.test(t.text)}`)
    const spoken = await until('Orbit speaking the answer', 30_000, async () => {
      const s = await page.evaluate(() => (window as unknown as { spoken: string[] }).spoken)
      return s.length > 0 && s
    })
    ev.push(`Orbit spoke: ${JSON.stringify(spoken)}`)
    ev.push(`Screenshot: ${await shot(page, 'claude-turns')}`)
    await page.getByRole('button', { name: /Voice|Stop speaking/ }).click()
  } finally {
    ev.push(`Last view: ${await page.screenshot({ path: join(HOME, `${currentStep}-last.png`) }).then(() => join(HOME, `${currentStep}-last.png`), () => 'none')}`)
    ev.push(`Voice lines seen: ${JSON.stringify(seenLines)}`)
    ev.push(...log.filter((l) => /voice|speech|stt|error/i.test(l)).slice(-15).map((l) => `log: ${l}`))
    await app.close()
  }
})

await step('board', async (ev) => {
  const folder = workFolder('board')
  const mic = spokenWav('board', 'Please list the files in this folder and tell me how many text files there are.')
  const { app, page, log } = await launch(mic)
  let live = false
  try {
    // A fresh home has no recent folders; a session started there (its turn left to run) makes the folder one, and a
    // reload lets the board box read it.
    await page.evaluate(
      (dir) => window.orbit.sessions.start({ provider: 'codex', model: 'gpt-6.1-terra', effort: null, fast: false, folder: dir, permissionProfile: 'auto', text: 'Board mic check: say ready.' }),
      folder,
    )
    await page.reload()
    await page.waitForSelector('[role="tablist"][aria-label="Navigation"]')
    // Orbit reopens the view last shown (a thread an earlier step opened); the box is on the board.
    const back = page.getByRole('button', { name: 'Home', exact: true })
    if (await back.isVisible()) await back.click()
    await page.getByRole('button', { name: /^Model:/ }).first().click()
    await page.getByRole('option', { name: /GPT-6\.2 Sol/ }).first().click()
    await voiceButton(page).click()
    ev.push(`Board line once on: ${JSON.stringify(await until('the board voice line', 15_000, async () => voiceLine(page)))}`)
    // The spoken request starts a session, whose thread opens with live voice on.
    ev.push(
      `Thread line: ${JSON.stringify(
        await until('live voice in the new thread', 120_000, async () => {
          const l = await voiceLine(page)
          return /^Live voice · (Listening|Hearing you|Codex said)/.test(l) && l
        }),
      )}`,
    )
    live = true
    // The thread that opened is the session the spoken words started (its heading is the title Orbit gives it).
    const started = await page.evaluate(async () =>
      (await window.orbit.sessions.list()).map((r) => ({ id: r.id, kind: r.kind, first: r.firstMessage, title: r.title })),
    )
    const mine = started.find((r) => /list the files/i.test(r.first ?? ''))
    if (!mine) throw new Error(`No session started from the spoken words: ${JSON.stringify(started)}`)
    const heading = await page.getByRole('heading').first().innerText()
    ev.push(`Sessions: ${started.length}; started by voice: ${JSON.stringify(mine.first)}; thread open: ${JSON.stringify(heading)}`)
    if (mine.title && heading !== mine.title) throw new Error(`The thread that opened is not the session started by voice: ${heading}`)
    ev.push(`Screenshot: ${await shot(page, 'board-start')}`)
    // Orbit holds a quit while its own turns run (it asks first): the turns stop before the quit below.
    const runs = started.filter((r) => r.kind === 'run').map((r) => r.id)
    await page.evaluate(async (ids) => Promise.all(ids.map((id) => window.orbit.runs.interrupt(id))), runs)
    await until('the turns to stop', 30_000, async () => (await Promise.all(runs.map((id) => threadText(page, id)))).every((t) => !t.working))
  } finally {
    ev.push(`Voice lines seen: ${JSON.stringify(seenLines.slice(-12))}`)
    ev.push(...log.filter((l) => /voice|realtime|error/i.test(l)).slice(-10).map((l) => `log: ${l}`))
    // Quitting with live voice on must exit, not hang.
    const t0 = Date.now()
    const pid = app.process().pid
    const closed = await within(app.close(), 30_000)
    if (!closed && pid) process.kill(pid, 'SIGKILL')
    ev.push(`Quit${live ? ' with live voice on' : ''}: ${closed ? `exited in ${Date.now() - t0} ms` : 'still running after 30 s'}`)
    if (!closed) throw new Error('Orbit did not quit')
  }
})

await step('settings', async (ev) => {
  const mic = spokenWav('quiet', ' ')
  const { app, page } = await launch(mic)
  try {
    await page.getByRole('button', { name: 'Settings' }).click()
    // The navigation strip has a Tasks tab too, so the section tab is found within the section nav.
    await page.getByRole('tablist', { name: 'Settings sections' }).getByRole('tab', { name: /^Voice/ }).click()
    const group = page.getByRole('tabpanel').getByRole('group', { name: 'Voice' })
    await group.waitFor()
    const t0 = Date.now()
    await group.getByText('Live voice').waitFor({ timeout: 30_000 })
    ev.push(`Live voice rows appeared ${Date.now() - t0} ms after the group`)
    ev.push(`Voice group: ${JSON.stringify(await group.innerText())}`)
    ev.push(`Screenshot: ${await shot(page, 'settings')}`)
  } finally {
    await app.close()
  }
})

/** Archives the Codex threads this run created, so they leave the Codex app's list. */
async function archiveCodexThreads(): Promise<void> {
  const db = new DatabaseSync(join(HOME, 'orbit.db'), { readOnly: true })
  const threads = (db.prepare("SELECT native_ref FROM runs WHERE provider = 'codex' AND native_ref IS NOT NULL").all() as { native_ref: string }[]).map((r) => r.native_ref)
  db.close()
  if (threads.length === 0) return
  const child = spawn(codexBinPath(), ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const rpc = new JsonRpcClient(child.stdout, child.stdin, 'codex app-server')
  try {
    await rpc.request('initialize', { clientInfo: { name: 'orbit-voice-acceptance', title: 'Orbit voice acceptance', version: '0.1.0' } })
    rpc.notify('initialized')
    for (const threadId of threads) {
      await rpc.request('thread/archive', { threadId }).then(
        () => console.log(`[voice] archived codex thread ${threadId}`),
        (err: unknown) => console.log(`[voice] archive ${threadId}: ${String(err)}`),
      )
    }
  } finally {
    rpc.close(new Error('closed'))
    child.kill()
  }
}
await archiveCodexThreads()

writeFileSync(join(HOME, 'voice-acceptance.json'), JSON.stringify(results, null, 2))
console.log(`[voice] ${results.filter((r) => r.ok).length}/${results.length} passed; home ${HOME}`)
process.exit(results.every((r) => r.ok) ? 0 : 1)
