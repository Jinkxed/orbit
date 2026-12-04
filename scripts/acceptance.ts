/**
 * Acceptance driver for plans 1 to 4. Launches the BUILT Electron app (run `pnpm build` first) through Playwright,
 * against a fresh temp ORBIT_HOME, and walks plan 1's steps 1 to 5, plan 2's steps 6 to 8 (housekeeping on
 * Codex Terra, decisions, handoff packet, file drift) and plan 3's steps 9 to 11 (second opinion, review, adopt, on
 * Claude Haiku and Codex Terra) and plan 4's steps 12 to 14 (recovery after a crash or quit, delivery uncertain,
 * search) and plan 5's steps 15 and 16 (sessions started outside Orbit: listed, filed on a click, dismissed,
 * archived, continued once quiet) and the detached runs plan's step 17 (Claude and Codex turns survive a quit or a
 * crash and are reattached at launch) with real Claude and Codex runs, and the Tasks plan's `for-you` step (one batch
 * of fixture turn endings through the Tasks runner on Claude Haiku and on Codex Terra, no app launched).
 * Screenshots land in docs/superpowers/plans/acceptance-shots/; results land in <ORBIT_HOME>/acceptance.json.
 *
 *   pnpm acceptance                 every step, fresh ORBIT_HOME
 *   pnpm acceptance 4 5             only these steps (set ORBIT_ACCEPT_HOME to reuse an earlier home)
 *   pnpm acceptance for-you         the Tasks session on both providers
 *
 * It never touches Orbit's real data root, archives every Codex thread it creates, and only ever kills
 * processes that the app under test spawned.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough, type Readable } from 'node:stream'
import { _electron as electron } from 'playwright'
import type { ElectronApplication, Page } from 'playwright'
// Explicit .ts extensions: this script runs under Node's type stripping, which resolves no others.
import { resolveClaudeBin } from '../src/main/providers/claude/binary.ts'
import { codexBinPath } from '../src/main/providers/codex/binary.ts'
import { resolveGeminiBin } from '../src/main/providers/gemini/binary.ts'
import { JsonRpcClient } from '../src/main/providers/jsonrpc.ts'
// The Tasks step's main-process modules are imported inside it (forYouModules), so steps 1 to 16 load as before.
import type { ClaudeAdapter } from '../src/main/providers/claude/adapter.ts'
import type { CodexAdapter } from '../src/main/providers/codex/adapter.ts'
import type { GeminiAdapter } from '../src/main/providers/gemini/adapter.ts'
import type { ChildLike } from '../src/main/providers/common.ts'
import type { Provider } from '../src/shared/types.ts'
import type { ForYouProvider } from '../src/shared/foryou.ts'
import { quitButton } from '../src/main/quitGuard.ts'
import { keeperGens, readKeeperMeta } from '../src/main/keeper/client.ts'
import { codexWatcherLogPath, readCodexWatcherRecord } from '../src/main/keeper/codexWatch.ts'
import { KEEPER_FILES, keeperDir } from '../src/main/keeper/protocol.ts'
import { readCodexServerRecord } from '../src/main/providers/codex/server.ts'
import { seedPreferredAgent } from './acceptance-home.ts'

const REPO = resolve(import.meta.dirname, '..')
const SHOTS = join(REPO, 'docs/superpowers/plans/acceptance-shots')
const HOME = realpathSync(process.env['ORBIT_ACCEPT_HOME'] ?? mkdtempSync(join(tmpdir(), 'orbit-accept-')))
// Orbit's own readers (keeper folders, the Codex server and watcher records) find its files through ORBIT_HOME.
process.env['ORBIT_HOME'] = HOME
const RESULTS = join(HOME, 'acceptance.json')
const GOAL = 'Orbit smoke'
const OTHER = 'Orbit second'
const RFP = 'Vendor RFP'
const RFP_OTHER = 'Other goal'
const RFP_DECISION_EDITED = 'Keep the 60 day renewal notice for the Vendor RFP.'
const OTHER_DECISION = 'Other goal: switch to a 30 day cancellation window.'
/** A distinctive part of OTHER_DECISION: a partial leak (a paraphrase that keeps it) still fails the check. */
const OTHER_MARK = '30 day cancellation'

type Status = 'PASS' | 'FAIL' | 'NOT POSSIBLE'
interface StepResult {
  step: string
  status: Status
  evidence: string[]
}

const results: StepResult[] = existsSync(RESULTS) ? (JSON.parse(readFileSync(RESULTS, 'utf8')) as StepResult[]) : []
const saveResults = () => writeFileSync(RESULTS, JSON.stringify(results, null, 2))

interface Goal {
  id: string
  title: string
  slug: string
  icon: string
  color: string
  tabPosition: number
  tabOpen: boolean
  homeFolder: string
  status: string
  summary: string
}
interface Run {
  id: string
  provider: string
  model: string
  status: string
  error: string | null
  nativeRef: string | null
  folder: string
  hasOutput: boolean
  outputSeenAt: string | null
  generatedTitle: string | null
  updateLine: string | null
}
interface Decision {
  id: string
  goalId: string
  text: string
  state: string
  madeBy: string
}

// ---------- helpers ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor<T>(label: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 180_000): Promise<T> {
  const until = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < until) {
    try {
      const v = await fn()
      if (v) return v
    } catch (err) {
      last = err
    }
    await sleep(500)
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${String(last)}` : ''}`)
}

interface Launched {
  app: ElectronApplication
  page: Page
  pid: number
}

/** Apps not yet quit; a step that throws leaves its app here and main closes it before the next step. */
const openApps = new Set<ElectronApplication>()

/** Main-process stdout and stderr of every launch, for housekeeping log lines. */
const mainLog: string[] = []

async function launch(extraEnv: Record<string, string> = {}): Promise<Launched> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('ORBIT_') && k !== 'ELECTRON_RENDERER_URL') env[k] = v
  }
  // The outside-session watcher stays off unless a step scopes its listing (outsideEnv); otherwise it would list
  // the machine's real sessions into this home.
  Object.assign(env, { ORBIT_HOME: HOME, ORBIT_OUTSIDE_WATCH: '0' }, extraEnv)
  const app = await electron.launch({ args: [REPO], cwd: REPO, env })
  for (const stream of [app.process().stdout, app.process().stderr]) {
    stream?.on('data', (b: Buffer) => mainLog.push(...b.toString('utf8').split('\n').filter((x) => x.trim())))
  }
  const page = await app.firstWindow()
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.waitForSelector('[role="tablist"][aria-label="Goals"]')
  // The tabs show before main's launch has finished; a step starts from a finished one.
  await page.evaluate(() => window.orbit.launched())
  const pid = app.process().pid
  if (!pid) throw new Error('No Electron main pid')
  openApps.add(app)
  console.log(`[accept] launched pid=${pid} env=${JSON.stringify(extraEnv)}`)
  return { app, page, pid }
}

/** One line per quit dialog shown (the stub closeApp installs writes them; a quit leaves no global to read). */
const QUIT_DIALOG_LOG = join(HOME, 'quit-dialog.log')
const quitDialogCalls = () => (existsSync(QUIT_DIALOG_LOG) ? readFileSync(QUIT_DIALOG_LOG, 'utf8').split('\n').filter((x) => x.trim()).length : 0)

/**
 * Closes an app the driver launched through app.close, the real quit path. A quit with background tasks running asks
 * first (src/main/quitGuard.ts): the dialog is replaced by a stub that logs each call to QUIT_DIALOG_LOG and answers
 * "Quit anyway", so a dialog that should not appear is caught without holding the quit. Returns how many it showed.
 */
async function closeApp(app: ElectronApplication): Promise<number> {
  const before = quitDialogCalls()
  await app.evaluate(
    ({ dialog }, { response, file }) => {
      const fs = process.getBuiltinModule('node:fs')
      dialog.showMessageBox = (async (...a: unknown[]) => {
        const opts = a.at(-1) as { message?: string }
        fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), message: opts?.message ?? null })}\n`)
        return { response, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
    },
    { response: quitButton('quit'), file: QUIT_DIALOG_LOG },
  )
  openApps.delete(app)
  await app.close()
  return quitDialogCalls() - before
}

async function quit(l: Launched): Promise<void> {
  const kids = descendants(l.pid)
  await closeApp(l.app)
  // Children the app spawned (claude, codex) should go with it; anything left is ours to clean up.
  await sleep(1500)
  for (const pid of kids) {
    if (alive(pid)) {
      console.log(`[accept] leftover child ${pid} after quit; killing it`)
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        /* already gone */
      }
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Every descendant pid of `root`, from ps. */
function descendants(root: number): number[] {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number) as [number, number])
  const out: number[] = []
  const queue = [root]
  while (queue.length) {
    const p = queue.shift()!
    for (const [pid, ppid] of rows) if (ppid === p) (out.push(pid), queue.push(pid))
  }
  return out
}

function args(pid: number): string {
  try {
    return execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

async function shot(page: Page, name: string): Promise<string> {
  mkdirSync(SHOTS, { recursive: true })
  const file = join(SHOTS, `${name}.png`)
  await page.screenshot({ path: file })
  return `docs/superpowers/plans/acceptance-shots/${name}.png`
}

const goals = (page: Page) => page.evaluate(() => window.orbit.goals.list()) as Promise<Goal[]>
const runsFor = (page: Page, goalId: string) =>
  page.evaluate((id) => window.orbit.runs.listForGoal(id), goalId) as Promise<Run[]>
async function goal(page: Page, title = GOAL): Promise<Goal> {
  const g = (await goals(page)).find((x) => x.title === title)
  if (!g) throw new Error(`No goal ${title}`)
  return g
}

function db<T>(fn: (d: DatabaseSync) => T): T {
  const d = new DatabaseSync(join(HOME, 'orbit.db'), { readOnly: true })
  try {
    return fn(d)
  } finally {
    d.close()
  }
}

function eventsOf(runId: string): { seq: number; type: string; payload: string }[] {
  return db((d) => d.prepare('SELECT seq, type, payload FROM events WHERE run_id = ? ORDER BY seq').all(runId) as never)
}

const eventTypes = (runId: string) => eventsOf(runId).map((e) => e.type).join(', ')

/**
 * Opens a tab; for a goal, waits until its detail has loaded (every run in the work log), so the composer below is
 * the one keyed to the goal's last run and is not remounted under the next click.
 */
async function openTab(page: Page, title: string): Promise<void> {
  const started = Date.now()
  await page.getByRole('tab', { name: new RegExp(title) }).click()
  // The Board tab is not a goal: nothing to wait for.
  const g = (await goals(page)).find((x) => x.title === title)
  const runs = g ? (await runsFor(page, g.id)).length : 0
  if (runs > 0) {
    await waitFor(`${title} detail`, async () => (await page.getByRole('list', { name: 'Work log' }).locator(':scope > li').count()) === runs || null, 30_000)
  }
  console.log(`[accept] opened ${title}: ${runs} run(s) shown after ${Date.now() - started}ms`)
}

/** Waits for the newest run of the goal to leave starting/running. */
async function waitRunSettled(page: Page, goalId: string, runId: string, timeoutMs = 240_000): Promise<Run> {
  return waitFor(
    `run ${runId} to settle`,
    async () => {
      const run = (await runsFor(page, goalId)).find((r) => r.id === runId)
      return run && run.status !== 'starting' && run.status !== 'running' ? run : null
    },
    timeoutMs,
  )
}

async function startFromComposer(page: Page, modelLabel: string, text: string, provider: 'Claude' | 'Codex'): Promise<void> {
  const newRun = page.getByRole('button', { name: 'New run', exact: true })
  if (await newRun.isVisible()) await newRun.click()
  const picker = page.getByRole('button', { name: /^Model:/ })
  if (!(await picker.getAttribute('aria-label'))?.endsWith(modelLabel)) {
    await picker.click()
    await page.getByRole('listbox', { name: 'Model' }).getByText(modelLabel, { exact: true }).click()
  }
  await page.getByLabel('Message').fill(text)
  // Plan 2: a new run on the other provider is a handoff, sent from its preview.
  const handoff = page.getByRole('button', { name: `Hand off to ${provider}` })
  if (await handoff.isVisible()) {
    await handoff.click()
    const dialog = page.getByRole('dialog', { name: `Hand off to ${provider}` })
    await dialog.getByRole('button', { name: 'Send', exact: true }).click()
    await dialog.waitFor({ state: 'detached', timeout: 15_000 })
    return
  }
  await page.getByRole('button', { name: `Start with ${provider}` }).click()
}

/** Writes an executable wrapper that logs everything Orbit writes to the CLI's stdin, then runs the real CLI. */
function stdinTee(name: string, realBin: string): { bin: string; log: string } {
  const dir = join(HOME, 'wrappers')
  mkdirSync(dir, { recursive: true })
  const bin = join(dir, name)
  const log = join(dir, `${name}.stdin.jsonl`)
  writeFileSync(bin, `#!/bin/sh\ntee -a '${log}' | '${realBin}' "$@"\n`)
  chmodSync(bin, 0o755)
  writeFileSync(log, '')
  return { bin, log }
}

function jsonLines(file: string): Record<string, unknown>[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Record<string, unknown>]
      } catch {
        return []
      }
    })
}

// ---------- codex housekeeping (own app-server, never the app's) ----------

/** A JSON-RPC client on its own codex app-server child, the same client the app uses. */
class CodexRpc {
  private readonly clientName: string
  constructor(clientName = 'orbit-acceptance') {
    this.clientName = clientName
  }
  private child = spawn(codexBinPath(), ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] })
  private rpc = new JsonRpcClient(this.child.stdout, this.child.stdin, 'codex app-server')
  request<T>(method: string, params: unknown): Promise<T> {
    return this.rpc.request(method, params) as Promise<T>
  }
  async init(): Promise<void> {
    await this.request('initialize', { clientInfo: { name: this.clientName, title: 'Orbit acceptance', version: '0.1.0' } })
    this.rpc.notify('initialized')
  }
  close(): void {
    this.rpc.close(new Error('closed'))
    this.child.kill()
  }
}

// ---------- steps ----------

function record(step: string, status: Status, evidence: string[]): void {
  const i = results.findIndex((r) => r.step === step)
  const entry = { step, status, evidence }
  if (i >= 0) results[i] = entry
  else results.push(entry)
  saveResults()
  console.log(`\n[accept] Step ${step}: ${status}\n  ${evidence.join('\n  ')}\n`)
}

async function createGoal(page: Page, title: string, icon?: string, color?: string): Promise<void> {
  // The plus beside search opens the New menu (New Todo, New Goal).
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await page.getByRole('menu', { name: 'New' }).getByRole('menuitem', { name: 'New Goal' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Title').fill(title)
  if (icon) await dialog.getByRole('radio', { name: icon, exact: true }).click()
  if (color) await dialog.getByRole('radio', { name: color, exact: true }).click()
  await dialog.getByRole('button', { name: 'Create goal' }).click()
  await waitFor(`goal ${title}`, async () => (await goals(page)).find((g) => g.title === title))
}

/** The tab layout toggle lives in the settings page's General section; Back returns to the view it was opened from. */
async function setLayout(page: Page, layout: 'Top' | 'Left'): Promise<void> {
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('tabpanel').getByRole('radio', { name: layout }).click()
  await page.getByRole('button', { name: 'Back' }).click()
  await page.getByRole('heading', { name: 'Settings' }).waitFor({ state: 'hidden' })
}

async function snapshotIdentity(page: Page) {
  const list = (await goals(page)).sort((a, b) => a.tabPosition - b.tabPosition)
  return {
    goals: list.map((g) => ({ id: g.id, title: g.title, icon: g.icon, color: g.color, tabPosition: g.tabPosition, tabOpen: g.tabOpen })),
    layout: await page.evaluate(() => window.orbit.settings.get('ui.layout')),
    selected: await page.evaluate(() => window.orbit.settings.get('ui.selected')),
    tabsOnScreen: await page.getByRole('tab').allInnerTexts(),
    selectedTabOnScreen: await page.locator('[role="tab"][aria-selected="true"]').innerText(),
    railVisible: await page.getByRole('navigation', { name: 'Goal navigation' }).isVisible(),
  }
}

async function step1(): Promise<void> {
  const ev: string[] = []
  let l = await launch()
  await createGoal(l.page, GOAL, 'Rocket', 'Emerald')
  await createGoal(l.page, OTHER)
  // Put "Orbit second" first so order is not just creation order, then select "Orbit smoke".
  await l.page.getByRole('tab', { name: new RegExp(OTHER) }).click({ button: 'right' })
  await l.page.getByRole('menuitem', { name: 'Move left' }).click()
  await openTab(l.page, GOAL)
  await setLayout(l.page, 'Left')
  await waitFor('left rail', () => l.page.getByRole('navigation', { name: 'Goal navigation' }).isVisible())
  const before = await snapshotIdentity(l.page)
  ev.push(`Before quit: ${JSON.stringify(before)}`)
  ev.push(`Screenshot before quit: ${await shot(l.page, '01-before-quit-left-layout')}`)
  await quit(l)

  l = await launch()
  await waitFor('selected goal view', () => l.page.getByRole('heading', { name: GOAL, level: 1 }).isVisible(), 15_000)
  // The rail's selection indicator animates into place after the saved selection loads.
  await sleep(1500)
  const after = await snapshotIdentity(l.page)
  ev.push(`After relaunch: ${JSON.stringify(after)}`)
  ev.push(`Screenshot after relaunch: ${await shot(l.page, '01-after-relaunch')}`)
  const smoke = after.goals.find((g) => g.title === GOAL)
  const same = JSON.stringify(before) === JSON.stringify(after)
  const ok =
    same &&
    smoke?.icon === 'rocket' &&
    smoke?.color === 'fg-data-emerald' &&
    after.layout === 'left' &&
    after.selected === smoke?.id &&
    after.goals[0]?.title === OTHER &&
    after.railVisible
  ev.push(`Identity, order, layout and selection identical across relaunch: ${same}`)
  // Back to the top strip for the remaining steps' screenshots.
  await setLayout(l.page, 'Top')
  await quit(l)
  record('1', ok ? 'PASS' : 'FAIL', ev)
}

async function step2(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  await openTab(page, GOAL)
  const g = await goal(page)
  const prompt = "Write notes.md with three bullet ideas for Orbit's name"
  await startFromComposer(page, 'Opus 5.5', prompt, 'Claude')
  ev.push(`Started Claude (Opus 5.5) run from the composer: "${prompt}"`)
  // Watch from the board so the output stays unseen until the goal is opened.
  await openTab(page, 'Home')
  const working = await waitFor(
    'board Working column',
    async () => {
      const col = page.getByRole('region', { name: 'Working' })
      return (await col.getByText(GOAL).count()) > 0 && (await goal(page)).status === 'working'
    },
    60_000,
  ).catch(() => false)
  ev.push(`Board shows ${GOAL} under Working while running: ${working}`)
  ev.push(`Screenshot while working: ${await shot(page, '02-board-working')}`)

  const runs = await waitFor('claude run', async () => (await runsFor(page, g.id)).find((r) => r.provider === 'claude'))
  let approvals = 0
  const settled = await waitFor(
    'claude run to settle',
    async () => {
      // Auto mode should not ask; if it does, record it and allow, so the step can still finish.
      const open = (await page.evaluate((id) => window.orbit.pending.list(id), g.id)) as { id: string; state: string }[]
      for (const p of open.filter((x) => x.state === 'open')) {
        approvals++
        await page.evaluate((id) => window.orbit.pending.answer(id, { kind: 'approval', decision: 'accept' }), p.id)
      }
      const run = (await runsFor(page, g.id)).find((r) => r.id === runs.id)
      return run && run.status !== 'starting' && run.status !== 'running' ? run : null
    },
    300_000,
  )
  ev.push(`Run ${settled.id} settled: status=${settled.status} model=${settled.model} hasOutput=${settled.hasOutput} error=${settled.error}`)
  if (approvals) ev.push(`Note: auto mode raised ${approvals} approval(s); the script allowed them`)
  const statusOnFinish = await waitFor('ready_to_review', async () => {
    const s = (await goal(page)).status
    return s === 'ready_to_review' ? s : null
  }, 15_000).catch(async () => (await goal(page)).status)
  // Broadcasts are throttled per goal, so the board can trail the bridge by a moment; 5s without the card is a UI bug.
  const inColumn = await waitFor(
    'card in Ready to review column',
    async () => (await page.getByRole('region', { name: 'Ready to review' }).getByText(GOAL).count()) > 0,
    5_000,
  ).catch(() => false)
  ev.push(`Goal status on finish: ${statusOnFinish}; card in Ready to review column within 5s: ${inColumn}`)
  ev.push(`Screenshot on finish: ${await shot(page, '02-board-ready-to-review')}`)

  await page.getByRole('button', { name: `Open ${GOAL}` }).click()
  const afterOpen = await waitFor('ready after open', async () => ((await goal(page)).status === 'ready' ? 'ready' : null), 15_000).catch(
    async () => (await goal(page)).status,
  )
  ev.push(`Goal status after opening it: ${afterOpen}`)
  ev.push(`Screenshot of the opened goal: ${await shot(page, '02-goal-opened-ready')}`)
  const notes = join(g.homeFolder, 'notes.md')
  const content = existsSync(notes) ? readFileSync(notes, 'utf8') : '(missing)'
  const bullets = content.split('\n').filter((x) => /^\s*[-*]\s/.test(x)).length
  ev.push(`${notes} has ${bullets} bullet lines`)
  ev.push(`Run event types: ${eventTypes(settled.id)}`)
  await quit(l)
  record(
    '2',
    working && settled.status === 'idle' && statusOnFinish === 'ready_to_review' && inColumn && afterOpen === 'ready' && bullets === 3
      ? 'PASS'
      : 'FAIL',
    ev,
  )
}

async function step3(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  await openTab(page, GOAL)
  const g = await goal(page)
  const prompt = 'Read notes.md and add a fourth bullet'
  await startFromComposer(page, 'GPT-6.2 Sol', prompt, 'Codex')
  ev.push(`Started Codex (GPT-6.2 Sol) run from the composer via New run: "${prompt}"`)
  const run = await waitFor('codex run', async () => (await runsFor(page, g.id)).find((r) => r.provider === 'codex'))
  const settled = await waitRunSettled(page, g.id, run.id, 300_000)
  ev.push(
    `Run ${settled.id} settled: status=${settled.status} model=${settled.model} folder=${settled.folder} thread=${settled.nativeRef} error=${settled.error}`,
  )
  const claudeRun = (await runsFor(page, g.id)).find((r) => r.provider === 'claude')
  ev.push(`Same folder as the Claude run: ${claudeRun?.folder === settled.folder} (${claudeRun?.folder})`)
  const notes = join(g.homeFolder, 'notes.md')
  const content = readFileSync(notes, 'utf8')
  const bullets = content.split('\n').filter((x) => /^\s*[-*]\s/.test(x)).length
  ev.push(`${notes} now has ${bullets} bullet lines`)
  ev.push(`Run event types: ${eventTypes(settled.id)}`)
  ev.push(`Screenshot: ${await shot(page, '03-codex-continued')}`)
  await quit(l)

  // The ChatGPT sidebar cannot be checked from here; thread/list on the bundled codex is the proxy.
  const rpc = new CodexRpc()
  let listed = false
  try {
    await rpc.init()
    const list = await rpc.request<{ data: { id: string; cwd?: string; preview?: string }[] }>('thread/list', { cwd: settled.folder, limit: 20 })
    listed = list.data.some((t) => t.id === settled.nativeRef)
    ev.push(`thread/list (bundled codex, cwd=${settled.folder}) ids: ${list.data.map((t) => t.id).join(', ')}; contains run thread: ${listed}`)
  } finally {
    rpc.close()
  }
  ev.push('ChatGPT Codex sidebar: not checkable from this environment; Chad to glance at the sidebar (thread is archived at the end of the run)')
  record('3', settled.status === 'idle' && bullets === 4 && listed && claudeRun?.folder === settled.folder ? 'PASS' : 'FAIL', ev)
}

async function step4(): Promise<void> {
  const ev: string[] = []
  const claudeTee = stdinTee('claude', await resolveClaudeBin())
  const codexTee = stdinTee('codex', codexBinPath())
  const l = await launch({ ORBIT_FORCE_PROMPTS: '1', ORBIT_CLAUDE_BIN: claudeTee.bin, ORBIT_CODEX_BIN: codexTee.bin })
  const { page } = l
  ev.push('Relaunched with ORBIT_FORCE_PROMPTS=1; claude and codex wrapped by a stdin tee so every message Orbit writes is logged')
  await openTab(page, GOAL)
  const g = await goal(page)
  let ok = true

  // Claude: a file write.
  {
    const before = new Set((await runsFor(page, g.id)).map((r) => r.id))
    const prompt = 'Create a file named approved.txt containing the single word yes. Do nothing else.'
    await startFromComposer(page, 'Opus 5.5', prompt, 'Claude')
    const run = await waitFor('claude run', async () => (await runsFor(page, g.id)).find((r) => !before.has(r.id)))
    const needs = await waitFor('needs_you', async () => ((await goal(page)).status === 'needs_you' ? true : null), 180_000).catch(() => false)
    const card = page.getByRole('group', { name: 'Needs you' })
    const target = join(g.homeFolder, 'approved.txt')
    const cardText = needs ? await card.innerText() : ''
    const pathShown = cardText.includes(target) || cardText.includes('approved.txt')
    ev.push(`Claude: goal moved to Needs you: ${needs}; card shows the file path: ${pathShown}`)
    ev.push(`Claude card text: ${JSON.stringify(cardText)}`)
    ev.push(`Screenshot Claude approval: ${await shot(page, '04-claude-needs-you')}`)
    if (needs) await card.getByRole('button', { name: 'Allow', exact: true }).dblclick()
    ev.push('Double-clicked Allow')
    const settled = await waitRunSettled(page, g.id, run.id)
    const pending = db((d) => d.prepare('SELECT provider_request_id AS rid, state FROM pending_requests WHERE run_id = ?').all(run.id) as { rid: string; state: string }[])
    const rids = new Set(pending.map((p) => p.rid))
    const responses = jsonLines(claudeTee.log).filter(
      (m) => m['type'] === 'control_response' && rids.has(String((m['response'] as Record<string, unknown>)?.['request_id'])),
    )
    const exists = existsSync(target) ? readFileSync(target, 'utf8').trim() : '(missing)'
    ev.push(`Claude pending rows: ${JSON.stringify(pending)}`)
    ev.push(`control_response lines Orbit wrote to claude stdin for those requests: ${responses.length} ${JSON.stringify(responses)}`)
    ev.push(`Claude run settled: status=${settled.status} error=${settled.error}; approved.txt=${JSON.stringify(exists)}`)
    ev.push(`Orbit event log types: ${eventTypes(run.id)}`)
    ev.push(`Screenshot after allow: ${await shot(page, '04-claude-allowed')}`)
    ok &&= needs && pathShown && pending.length === 1 && responses.length === 1 && settled.status === 'idle' && exists === 'yes'
  }

  // Codex: a shell command.
  {
    const before = new Set((await runsFor(page, g.id)).map((r) => r.id))
    const prompt = 'Run this exact shell command and nothing else: echo orbit > shell.txt'
    await startFromComposer(page, 'GPT-6.2 Sol', prompt, 'Codex')
    const run = await waitFor('codex run', async () => (await runsFor(page, g.id)).find((r) => !before.has(r.id)))
    const needs = await waitFor('needs_you', async () => ((await goal(page)).status === 'needs_you' ? true : null), 180_000).catch(() => false)
    const card = page.getByRole('group', { name: 'Needs you' })
    const cardText = needs ? await card.innerText() : ''
    ev.push(`Codex: goal moved to Needs you: ${needs}; card text: ${JSON.stringify(cardText)}`)
    ev.push(`Screenshot Codex approval: ${await shot(page, '04-codex-needs-you')}`)
    if (needs) await card.getByRole('button', { name: 'Allow', exact: true }).dblclick()
    ev.push('Double-clicked Allow')
    const settled = await waitRunSettled(page, g.id, run.id)
    const pending = db((d) => d.prepare('SELECT provider_request_id AS rid, state FROM pending_requests WHERE run_id = ?').all(run.id) as { rid: string; state: string }[])
    // Stored ids carry the adapter's instance and connection prefix (`c3f9a1b2e.1:0`); the wire id is the part after it (`0`).
    const rids = new Set(pending.map((p) => p.rid.replace(/^c[^:]+:/, '')))
    // A JSON-RPC response from the client: an id and a result, no method.
    const responses = jsonLines(codexTee.log).filter((m) => !('method' in m) && 'result' in m && rids.has(String(m['id'])))
    const file = join(g.homeFolder, 'shell.txt')
    const exists = existsSync(file) ? readFileSync(file, 'utf8').trim() : '(missing)'
    ev.push(`Codex pending rows: ${JSON.stringify(pending)}`)
    ev.push(`JSON-RPC responses Orbit wrote to codex stdin for those requests: ${responses.length} ${JSON.stringify(responses)}`)
    ev.push(`Codex run settled: status=${settled.status} error=${settled.error}; shell.txt=${JSON.stringify(exists)}`)
    ev.push(`Orbit event log types: ${eventTypes(run.id)}`)
    ev.push(`Screenshot after allow: ${await shot(page, '04-codex-allowed')}`)
    ok &&= needs && pending.length >= 1 && responses.length === pending.length && settled.status === 'idle' && exists === 'orbit'
  }
  await quit(l)
  record('4', ok ? 'PASS' : 'FAIL', ev)
}

async function step5(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  await openTab(page, GOAL)
  const g = await goal(page)
  const before = new Set((await runsFor(page, g.id)).map((r) => r.id))
  const prompt = 'Run the shell command `sleep 45` and then reply with the word done.'
  await startFromComposer(page, 'GPT-6.2 Sol', prompt, 'Codex')
  const run = await waitFor('codex run', async () => (await runsFor(page, g.id)).find((r) => !before.has(r.id)))
  // Mid-turn: the turn started and the command is underway.
  await waitFor('turn under way', async () => eventsOf(run.id).some((e) => e.type === 'tool.started'), 120_000).catch(() =>
    waitFor('turn started', async () => eventsOf(run.id).some((e) => e.type === 'turn.started'), 30_000),
  )
  const kids = descendants(l.pid).filter((pid) => /codex/.test(args(pid)) && / app-server/.test(args(pid)))
  const direct = kids.filter((pid) => Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim()) === l.pid)
  ev.push(`Electron main pid ${l.pid}; its codex app-server children: ${direct.map((p) => `${p} (${args(p)})`).join('; ')}`)
  if (direct.length !== 1) throw new Error(`Expected one codex app-server child of ${l.pid}, found ${direct.length}`)
  process.kill(direct[0]!, 'SIGKILL')
  ev.push(`Sent SIGKILL to ${direct[0]} mid-turn (events so far: ${eventTypes(run.id)})`)
  const settled = await waitRunSettled(page, g.id, run.id, 30_000)
  const after = await goal(page)
  const status = after.status
  ev.push(`Run status: ${settled.status}; error: ${JSON.stringify(settled.error)}`)
  ev.push(`Stderr tail in the error: ${/Last stderr:/.test(settled.error ?? '') ? 'present' : 'absent (the child wrote nothing to stderr before the kill)'}`)
  ev.push(`Goal status: ${status}; board summary: ${JSON.stringify(after.summary)}`)
  await page.getByText('codex app-server exited', { exact: false }).first().scrollIntoViewIfNeeded().catch(() => {})
  ev.push(`Screenshot: ${await shot(page, '05-codex-killed')}`)
  await quit(l)
  record('5', settled.status === 'failed' && /codex app-server exited/.test(settled.error ?? '') && status !== 'done' ? 'PASS' : 'FAIL', ev)
}

// ---------- plan 2 steps (context) ----------

const decisionsOf = (page: Page, goalId: string) =>
  page.evaluate((id) => window.orbit.decisions.list(id), goalId) as Promise<Decision[]>

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** Waits for a new run of the goal, allowing any approval auto mode raises (counted), until it settles. */
async function settleAllowing(page: Page, goalId: string, before: Set<string>, timeoutMs = 300_000): Promise<{ run: Run; approvals: number }> {
  const started = await waitFor('new run', async () => (await runsFor(page, goalId)).find((r) => !before.has(r.id)))
  let approvals = 0
  const run = await waitFor(
    `run ${started.id} to settle`,
    async () => {
      const open = (await page.evaluate((id) => window.orbit.pending.list(id), goalId)) as { id: string; state: string }[]
      for (const p of open.filter((x) => x.state === 'open')) {
        approvals++
        await page.evaluate((id) => window.orbit.pending.answer(id, { kind: 'approval', decision: 'accept' }), p.id)
      }
      const r = (await runsFor(page, goalId)).find((x) => x.id === started.id)
      return r && r.status !== 'starting' && r.status !== 'running' ? r : null
    },
    timeoutMs,
  )
  return { run, approvals }
}

/** The stored first user message of a run, and the handoff row its step was started with. */
function firstMessageAndHandoff(runId: string): { text: string; handoff: { packet: string; removed: string } | undefined } {
  const first = eventsOf(runId).find((e) => e.type === 'message')
  const payload = first ? (JSON.parse(first.payload) as { role?: string; text?: string }) : {}
  const handoff = db(
    (d) =>
      d.prepare('SELECT h.packet, h.removed FROM handoffs h JOIN runs r ON r.step_id = h.step_id WHERE r.id = ?').get(runId) as
        | { packet: string; removed: string }
        | undefined,
  )
  return { text: payload.role === 'user' ? (payload.text ?? '') : '', handoff }
}

const fenced = (text: string): string => /<orbit_context>([\s\S]*)<\/orbit_context>/.exec(text)?.[1] ?? ''

const housekeepingLog = () => mainLog.filter((l) => /housekeeping/i.test(l))

async function openHandoff(page: Page, modelLabel: string, provider: 'Claude' | 'Codex', text: string) {
  const newRun = page.getByRole('button', { name: 'New run', exact: true })
  if (await newRun.isVisible()) await newRun.click()
  const picker = page.getByRole('button', { name: /^Model:/ })
  if (!(await picker.getAttribute('aria-label'))?.endsWith(modelLabel)) {
    await picker.click()
    await page.getByRole('listbox', { name: 'Model' }).getByText(modelLabel, { exact: true }).click()
  }
  await page.getByLabel('Message').fill(text)
  await page.getByRole('button', { name: `Hand off to ${provider}` }).click()
  const dialog = page.getByRole('dialog', { name: `Hand off to ${provider}` })
  await dialog.waitFor()
  return dialog
}

async function step6(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  // Housekeeping backend on the settings page (General section): Terra (codex).
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('tabpanel').getByRole('button', { name: /^Housekeeping:/ }).click()
  await page.getByRole('listbox', { name: 'Housekeeping' }).getByText('Terra', { exact: true }).click()
  const backend = await waitFor('housekeeping setting', async () => {
    const v = await page.evaluate(() => window.orbit.settings.get('housekeeping.backend'))
    return v === 'codex' ? v : null
  }, 10_000)
  ev.push(`Picked Terra on the settings page; housekeeping.backend = ${backend} (in the temp ORBIT_HOME)`)
  ev.push(`Screenshot of the settings page: ${await shot(page, 'plan2-06-settings-terra')}`)
  await page.getByRole('button', { name: 'Back' }).click()
  await page.getByRole('heading', { name: 'Settings' }).waitFor({ state: 'hidden' })

  await createGoal(page, RFP)
  await openTab(page, RFP)
  const g = await goal(page, RFP)
  const prompt =
    'Create answers.md with exactly two numbered answers: "1. Renewal notice: 60 days." and "2. Pricing: fixed for year one." ' +
    'Then end your reply with this exact line: Decision: keep the 60 day renewal notice.'
  const before = new Set((await runsFor(page, g.id)).map((r) => r.id))
  const startedAt = Date.now()
  await startFromComposer(page, 'Opus 5.5', prompt, 'Claude')
  ev.push(`Started Claude (Opus 5.5) run in ${RFP}: "${prompt}"`)
  const { run: settled, approvals } = await settleAllowing(page, g.id, before)
  const settledAt = Date.now()
  ev.push(`Run ${settled.id} settled: status=${settled.status} model=${settled.model} error=${settled.error} (${Math.round((settledAt - startedAt) / 1000)}s)`)
  if (approvals) ev.push(`Note: auto mode raised ${approvals} approval(s); the script allowed them`)
  const answers = join(g.homeFolder, 'answers.md')
  const content = existsSync(answers) ? readFileSync(answers, 'utf8') : '(missing)'
  const numbered = content.split('\n').filter((x) => /^\s*\d+\.\s/.test(x)).length
  ev.push(`answers.md: ${JSON.stringify(content)} (${numbered} numbered answers)`)

  // Housekeeping: a generated title and a decision candidate, up to 120s after the run settles.
  const deadline = settledAt + 120_000
  let title: string | null = null
  let candidate: Decision | undefined
  while (Date.now() < deadline && (!title || !candidate)) {
    title = (await runsFor(page, g.id)).find((r) => r.id === settled.id)?.generatedTitle ?? null
    candidate = (await decisionsOf(page, g.id)).find((d) => d.state === 'candidate')
    if (!title || !candidate) await sleep(1000)
  }
  const waited = Math.round((Date.now() - settledAt) / 1000)
  const final = (await runsFor(page, g.id)).find((r) => r.id === settled.id)!
  ev.push(`Generated title (runs.generated_title): ${JSON.stringify(final.generatedTitle)}`)
  ev.push(`Generated update line (runs.update_line): ${JSON.stringify(final.updateLine)}`)
  ev.push(`Decision candidate after ${waited}s: ${candidate ? JSON.stringify({ text: candidate.text, madeBy: candidate.madeBy, state: candidate.state }) : 'none found'}`)
  ev.push(`Main-process housekeeping log lines: ${JSON.stringify(housekeepingLog())}`)
  await sleep(500)
  ev.push(`Screenshot with generated title and candidate: ${await shot(page, 'plan2-06-generated')}`)

  let confirmed: Decision | undefined
  if (candidate) {
    const rows = page.getByRole('list', { name: 'Generated decisions' }).getByRole('listitem')
    const item = rows.filter({ hasText: candidate.text }).first()
    ev.push(`Candidate row: ${JSON.stringify(await item.innerText())}; shows the Generated label: ${(await item.innerText()).includes('Generated')}`)
    await item.getByRole('button', { name: 'Edit', exact: true }).click()
    // Editing swaps the text for an input, so the row is found by its input from here on.
    const editing = rows.filter({ has: page.getByLabel('Decision text') })
    await editing.getByLabel('Decision text').fill(RFP_DECISION_EDITED)
    await editing.getByRole('button', { name: 'Confirm', exact: true }).click()
    confirmed = await waitFor('confirmed decision', async () =>
      (await decisionsOf(page, g.id)).find((d) => d.id === candidate!.id && d.state === 'confirmed'),
    15_000)
    ev.push(`Edited and confirmed through the UI: ${JSON.stringify({ text: confirmed.text, madeBy: confirmed.madeBy, state: confirmed.state })}`)
    const ownRow = page.getByRole('list', { name: 'Your decisions' }).getByRole('listitem').filter({ hasText: RFP_DECISION_EDITED })
    await ownRow.waitFor({ timeout: 5_000 })
    ev.push(`Confirmed row label: ${JSON.stringify(await ownRow.innerText())}`)
    ev.push(`Screenshot after confirming: ${await shot(page, 'plan2-06-confirmed')}`)
  } else {
    // Step 7 needs a decision: record Chad's own so the handoff checks still run; step 6 does not pass on it.
    await page.getByLabel('Record a decision').fill(RFP_DECISION_EDITED)
    await page.getByRole('button', { name: 'Record', exact: true }).click()
    await waitFor('own decision', async () => (await decisionsOf(page, g.id)).find((d) => d.text === RFP_DECISION_EDITED), 10_000)
    ev.push(`No decision found within 120s; recorded "${RFP_DECISION_EDITED}" as Chad's own decision so step 7 can run`)
  }
  await quit(l)
  record(
    '6',
    settled.status === 'idle' && numbered === 2 && !!final.generatedTitle && !!confirmed &&
      confirmed.text === RFP_DECISION_EDITED && confirmed.madeBy === 'chad'
      ? 'PASS'
      : 'FAIL',
    ev,
  )
}

async function step7(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  const rfp = await goal(page, RFP)
  await createGoal(page, RFP_OTHER)
  await openTab(page, RFP_OTHER)
  const other = await goal(page, RFP_OTHER)
  await page.getByLabel('Record a decision').fill(OTHER_DECISION)
  await page.getByRole('button', { name: 'Record', exact: true }).click()
  await waitFor('other decision', async () => (await decisionsOf(page, other.id)).find((d) => d.text === OTHER_DECISION), 10_000)
  ev.push(`${RFP_OTHER}: recorded its own decision "${OTHER_DECISION}" through the UI`)
  // Each goal gets its own home folder; "same folder" is exercised by Other goal writing into Vendor RFP's folder.
  const otherFile = join(rfp.homeFolder, 'other.md')
  // The Write tool, not Bash: Orbit records project-folder files from the write tools' own paths.
  const prompt = `Use the Write tool (not Bash) to create the file ${otherFile} containing the single line: other goal draft. Do nothing else.`
  const before = new Set((await runsFor(page, other.id)).map((r) => r.id))
  await startFromComposer(page, 'Opus 5.5', prompt, 'Claude')
  const { run: otherRun, approvals } = await settleAllowing(page, other.id, before)
  ev.push(`${RFP_OTHER} Claude run ${otherRun.id}: status=${otherRun.status}; wrote ${otherFile}: ${existsSync(otherFile)}${approvals ? `; ${approvals} approval(s) allowed` : ''}`)
  const otherFiles = await waitFor('other artifacts', async () => {
    const files = (await page.evaluate((id) => window.orbit.artifacts.current(id), other.id)) as { path: string }[]
    return files.length ? files : null
  }, 30_000).catch(() => [] as { path: string }[])
  ev.push(`${RFP_OTHER} artifact versions: ${JSON.stringify(otherFiles.map((f) => f.path))}`)
  const otherReal = existsSync(otherFile) ? realpathSync(otherFile) : otherFile
  const otherVersioned = otherFiles.some((f) => f.path === otherReal)
  const usedWrite = eventsOf(otherRun.id).some((e) => e.type === 'tool.started' && (JSON.parse(e.payload) as { name?: string }).name === 'Write')
  ev.push(`${RFP_OTHER} run used the Write tool: ${usedWrite}; other.md is versioned for ${RFP_OTHER}: ${otherVersioned}`)

  await openTab(page, RFP)
  const answers = realpathSync(join(rfp.homeFolder, 'answers.md'))
  const hash12 = sha256(answers).slice(0, 12)
  const rfpDecisions = await decisionsOf(page, rfp.id)
  const confirmed = rfpDecisions.find((d) => d.text === RFP_DECISION_EDITED)
  ev.push(`${RFP} decisions now: ${JSON.stringify(rfpDecisions.map((d) => ({ text: d.text, state: d.state, madeBy: d.madeBy })))}`)
  ev.push(`answers.md sha256 on disk: ${sha256(answers)} (short ${hash12})`)

  const instruction = 'Reply in one line quoting the decision and the answers.md hash from the Orbit context. Do not edit any files.'
  const dialog = await openHandoff(page, 'GPT-6.2 Sol', 'Codex', instruction)
  const decisionsShown = await dialog.getByRole('list', { name: 'Decisions' }).getByRole('listitem').allInnerTexts().catch(() => [] as string[])
  const filesShown = await dialog.getByRole('list', { name: 'Files' }).getByRole('listitem').allInnerTexts().catch(() => [] as string[])
  const dialogText = await dialog.innerText()
  ev.push(`Preview decisions: ${JSON.stringify(decisionsShown)}`)
  ev.push(`Preview files: ${JSON.stringify(filesShown)}`)
  const previewOk =
    dialogText.includes(RFP_DECISION_EDITED) &&
    filesShown.some((f) => f.includes('answers.md') && f.includes(hash12)) &&
    !dialogText.includes(OTHER_DECISION) &&
    !dialogText.includes(OTHER_MARK) &&
    !dialogText.includes('other.md')
  ev.push(`Preview shows Vendor RFP's decision and answers.md@${hash12}, and neither Other goal's decision ("${OTHER_MARK}") nor other.md: ${previewOk}`)
  ev.push(`Screenshot of the preview: ${await shot(page, 'plan2-07-handoff-preview')}`)

  const beforeHandoff = new Set((await runsFor(page, rfp.id)).map((r) => r.id))
  await dialog.getByRole('button', { name: 'Send', exact: true }).click()
  await dialog.waitFor({ state: 'detached', timeout: 15_000 })
  const { run: codexRun } = await settleAllowing(page, rfp.id, beforeHandoff)
  const { text, handoff } = firstMessageAndHandoff(codexRun.id)
  const ctx = fenced(text)
  ev.push(`Codex run ${codexRun.id}: status=${codexRun.status} model=${codexRun.model} thread=${codexRun.nativeRef} error=${codexRun.error}`)
  ev.push(`Stored first user message: ${JSON.stringify(text)}`)
  const packet = handoff ? (JSON.parse(handoff.packet) as { decisions: { id: string }[]; files: { path: string; sha256: string }[] }) : null
  const packetGoals = packet
    ? db((d) => packet.decisions.map((x) => (d.prepare('SELECT goal_id FROM decisions WHERE id = ?').get(x.id) as { goal_id: string }).goal_id))
    : []
  ev.push(`handoffs row: packet=${handoff?.packet} removed=${handoff?.removed}`)
  const sentOk =
    text.startsWith(instruction) &&
    ctx.includes(RFP_DECISION_EDITED) &&
    ctx.includes(hash12) &&
    !text.includes(OTHER_DECISION) &&
    !text.includes(OTHER_MARK) &&
    !(handoff?.packet ?? '').includes(OTHER_MARK) &&
    !text.includes('other.md') &&
    !!packet &&
    packetGoals.every((id) => id === rfp.id) &&
    packet.files.every((f) => !f.path.endsWith('other.md')) &&
    packet.files.some((f) => f.path === answers && f.sha256.startsWith(hash12))
  ev.push(
    `First message inside <orbit_context> has the decision: ${ctx.includes(RFP_DECISION_EDITED)}; has ${hash12}: ${ctx.includes(hash12)}; ` +
      `no Other goal decision: ${!text.includes(OTHER_DECISION)}; no "${OTHER_MARK}" in message or packet: ${!text.includes(OTHER_MARK) && !(handoff?.packet ?? '').includes(OTHER_MARK)}; ` +
      `no other.md: ${!text.includes('other.md')}; packet decisions all Vendor RFP's: ${packetGoals.every((id) => id === rfp.id)}`,
  )
  const reply = eventsOf(codexRun.id)
    .map((e) => JSON.parse(e.payload) as { type: string; role?: string; text?: string; final?: boolean })
    .filter((e) => e.type === 'message' && e.role === 'assistant')
    .pop()
  ev.push(`Codex reply: ${JSON.stringify(reply?.text ?? null)}`)
  await sleep(500)
  ev.push(`Screenshot after the handoff run: ${await shot(page, 'plan2-07-handoff-sent')}`)
  ev.push('Codex thread archived at the end of the acceptance run')
  await quit(l)
  record('7', previewOk && sentOk && otherVersioned && usedWrite && codexRun.status === 'idle' && !!confirmed ? 'PASS' : 'FAIL', ev)
}

async function step8(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  await openTab(page, RFP)
  const rfp = await goal(page, RFP)
  const answers = realpathSync(join(rfp.homeFolder, 'answers.md'))
  const instruction = 'Reply with the single word ok. Do not edit any files.'
  let dialog = await openHandoff(page, 'Opus 5.5', 'Claude', instruction)
  const row = () => dialog.getByRole('list', { name: 'Files' }).getByRole('listitem').filter({ hasText: 'answers.md' })
  const atOpen = await row().innerText()
  ev.push(`Preview (Codex to Claude) opened; answers.md row: ${JSON.stringify(atOpen)}`)

  const preEdit = sha256(answers)
  ev.push(`answers.md sha256 before the edit: ${preEdit}`)
  appendFileSync(answers, '3. Added after the preview opened.\n')
  ev.push(`Appended a line to ${answers} on disk while the preview was open; new sha256 ${sha256(answers).slice(0, 12)}`)
  await sleep(1500)
  const liveRow = await row().innerText()
  const liveWarning = liveRow.includes('Changed since')
  ev.push(`Open preview shows "Changed since" without reopening: ${liveWarning} (row: ${JSON.stringify(liveRow)})`)
  ev.push(`Screenshot after the edit: ${await shot(page, 'plan2-08-preview-after-edit')}`)

  const runsBefore = (await runsFor(page, rfp.id)).length
  await dialog.getByRole('button', { name: 'Send', exact: true }).click()
  const alert = await dialog.getByRole('alert').innerText({ timeout: 10_000 }).catch(() => '(no alert)')
  // The product message is matched as a substring; any prefix in front of it is recorded as shown to Chad.
  const rejected = alert.includes('A file changed since the preview. Review again.')
  const runsAfterReject = (await runsFor(page, rfp.id)).length
  ev.push(`Send rejected with: ${JSON.stringify(alert)}; contains the expected message: ${rejected}; exact: ${alert.trim() === 'A file changed since the preview. Review again.'}; runs before/after: ${runsBefore}/${runsAfterReject}`)
  ev.push(`Screenshot of the rejection: ${await shot(page, 'plan2-08-send-rejected')}`)

  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Hand off to Claude' }).click()
  dialog = page.getByRole('dialog', { name: 'Hand off to Claude' })
  await dialog.waitFor()
  const reopened = await row().innerText()
  const reopenedWarning = reopened.includes('Changed since')
  ev.push(`Reopened preview answers.md row: ${JSON.stringify(reopened)}; shows "Changed since": ${reopenedWarning}`)
  ev.push(`Screenshot of the reopened preview: ${await shot(page, 'plan2-08-preview-reopened')}`)

  const before = new Set((await runsFor(page, rfp.id)).map((r) => r.id))
  await dialog.getByRole('button', { name: 'Send', exact: true }).click()
  await dialog.waitFor({ state: 'detached', timeout: 15_000 })
  const { run, approvals } = await settleAllowing(page, rfp.id, before)
  const { text, handoff } = firstMessageAndHandoff(run.id)
  const ctxLines = fenced(text).split('\n')
  const changedLine = ctxLines.slice(ctxLines.indexOf('Files')).find((x) => x.startsWith('- ') && x.includes('answers.md')) ?? ''
  const sentFile = handoff
    ? (JSON.parse(handoff.packet) as { files: { path: string; sha256: string }[] }).files.find((f) => f.path === answers)
    : undefined
  const hashIsPreEdit = sentFile?.sha256 === preEdit && changedLine.includes(preEdit.slice(0, 12))
  ev.push(`Packet answers.md sha256: ${sentFile?.sha256 ?? '(none)'}; equals the pre-edit hash: ${hashIsPreEdit}`)
  ev.push(`Send after review started Claude run ${run.id}: status=${run.status} error=${run.error}${approvals ? `; ${approvals} approval(s) allowed` : ''}`)
  ev.push(`Its packet's answers.md line: ${JSON.stringify(changedLine)}`)
  ev.push(`Screenshot after the send: ${await shot(page, 'plan2-08-sent')}`)
  await quit(l)
  record(
    '8',
    rejected && runsAfterReject === runsBefore && reopenedWarning && run.status === 'idle' &&
      changedLine.includes('(changed since recorded)') && hashIsPreEdit
      ? 'PASS'
      : 'FAIL',
    ev,
  )
}


// ---------- plan 3 steps (compare) ----------

const CMP = 'Compare'
/** The answer's sentinel. The prompt names its two halves apart, so only the model's reply holds the joined form. */
const SENTINEL = 'ZEBRA-QUILL'
/**
 * The provider of the answered run (and so of the adopt run). Claude Haiku by default; ORBIT_ACCEPT_SOURCE=codex runs
 * the same steps with a Codex Terra source, for when the Claude CLI cannot sign in.
 */
const SOURCE = process.env['ORBIT_ACCEPT_SOURCE'] === 'codex' ? 'codex' : 'claude'
const SOURCE_MODEL = SOURCE === 'codex' ? 'GPT-6.1 Terra' : 'Haiku 5.5'

interface ComparisonRow {
  id: string
  kind: string
  runId: string
  folder: string
  targetKind: string
  targetSha256: string | null
  snapshotPath: string | null
}

function comparisonRows(goalId: string): ComparisonRow[] {
  return db(
    (d) =>
      d
        .prepare(
          `SELECT c.id, c.kind, r.id AS runId, r.folder, c.target_kind AS targetKind, c.target_sha256 AS targetSha256,
                  c.snapshot_path AS snapshotPath
             FROM comparisons c JOIN runs r ON r.step_id = c.step_id WHERE c.goal_id = ? ORDER BY c.created_at, r.started_at`,
        )
        .all(goalId) as never,
  )
}

/** The stored first user message of a run. */
const firstUserMessage = (runId: string): string => firstMessageAndHandoff(runId).text

/** The last final assistant message of a run, from the event log. */
function finalAnswerText(runId: string): string | null {
  const finals = eventsOf(runId)
    .map((e) => JSON.parse(e.payload) as { type: string; role?: string; text?: string; final?: boolean })
    .filter((e) => e.type === 'message' && e.role === 'assistant' && e.final)
  return finals.pop()?.text ?? null
}

/** Every path under dir, relative to it ('/' for dir itself); empty when dir is missing. */
const folderListing = (dir: string): string[] =>
  existsSync(dir) ? execFileSync('find', [dir, '-print'], { encoding: 'utf8' }).trim().split('\n').map((p) => p.slice(dir.length) || '/') : []

/** Picks a model in a model picker (composer or preview), opening More when the model sits under it. */
async function pickModel(page: Page, scope: Page | ReturnType<Page['getByRole']>, label: string): Promise<void> {
  const picker = scope.getByRole('button', { name: /^Model:/ })
  if ((await picker.getAttribute('aria-label'))?.endsWith(label)) return
  await picker.click()
  const list = page.getByRole('listbox', { name: 'Model' })
  const option = list.getByText(label, { exact: true })
  if (!(await option.isVisible())) await list.getByText(/^more$/i).click()
  await option.click()
  await waitFor(`model ${label}`, async () => ((await picker.getAttribute('aria-label'))?.endsWith(label) ? true : null), 5_000)
}

/** Clicks a comparison action, opens its preview, picks the model, sends, and returns the new run's id. */
async function sendComparison(
  page: Page,
  goalId: string,
  open: () => Promise<void>,
  title: RegExp,
  send: RegExp,
  modelLabel: string,
  ev: string[],
): Promise<{ runId: string | null; error: string | null }> {
  const before = new Set(comparisonRows(goalId).map((c) => c.runId))
  await open()
  const dialog = page.getByRole('dialog', { name: title })
  await dialog.waitFor({ timeout: 60_000 })
  const defaultModel = await dialog.getByRole('button', { name: /^Model:/ }).getAttribute('aria-label')
  await pickModel(page, dialog, modelLabel)
  ev.push(`Preview "${title.source}" opened; default agent ${JSON.stringify(defaultModel)}; picked ${modelLabel}`)
  await dialog.getByRole('button', { name: send }).click()
  const closed = await dialog.waitFor({ state: 'detached', timeout: 30_000 }).then(() => true, () => false)
  if (!closed) {
    const error = await dialog.getByRole('alert').innerText().catch(() => '(dialog still open, no alert)')
    return { runId: null, error }
  }
  const row = await waitFor('comparison row', async () => comparisonRows(goalId).find((c) => !before.has(c.runId)), 15_000)
  return { runId: row.runId, error: null }
}

async function step9(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  await createGoal(page, CMP)
  await openTab(page, CMP)
  const g = await goal(page, CMP)
  // The sentinel's halves are named apart: a second opinion carries this question, never the reply that joins them.
  // Claude: the Write tool, since Orbit versions Claude's files from the write tools' own paths.
  const prompt =
    `${SOURCE === 'claude' ? 'Use the Write tool to create' : 'Create the file'} answer.md containing a numbered list of exactly three tips for writing a clear git commit message. ` +
    'Then reply with one sentence summarizing the file, and end the reply with the uppercase words ZEBRA and QUILL joined by a single hyphen, no spaces.'
  await pickModel(page, page, SOURCE_MODEL)
  await page.getByLabel('Message').fill(prompt)
  await page.getByRole('button', { name: new RegExp(`^start with ${SOURCE}$`, 'i') }).click()
  ev.push(`Started ${SOURCE} (${SOURCE_MODEL}) run in ${CMP}: ${JSON.stringify(prompt)}`)
  const { run, approvals } = await settleAllowing(page, g.id, new Set())
  const answer = finalAnswerText(run.id) ?? ''
  const file = join(g.homeFolder, 'answer.md')
  const fileText = existsSync(file) ? readFileSync(file, 'utf8') : '(missing)'
  ev.push(`Run ${run.id}: status=${run.status} model=${run.model} error=${run.error}${approvals ? `; ${approvals} approval(s) allowed` : ''}`)
  ev.push(`Final answer: ${JSON.stringify(answer)}; contains ${SENTINEL}: ${answer.includes(SENTINEL)}`)
  ev.push(`answer.md: ${JSON.stringify(fileText)}`)
  const files = await waitFor('answer.md version', async () => {
    const f = (await page.evaluate((id) => window.orbit.artifacts.current(id), g.id)) as { path: string }[]
    return f.some((x) => x.path.endsWith('/answer.md')) ? f : null
  }, 30_000).catch(() => [] as { path: string }[])
  ev.push(`Recorded versions: ${JSON.stringify(files.map((f) => f.path))}`)

  // Both actions from the run log, on the finished run.
  const item = page.getByRole('list', { name: 'Work log' }).locator(':scope > li').filter({ has: page.getByRole('button', { name: /^second opinion$/i }) }).first()
  await item.waitFor({ timeout: 30_000 })
  const opinion = await sendComparison(
    page, g.id, () => item.getByRole('button', { name: /^second opinion$/i }).click(), /^second opinion$/i, /^get second opinion$/i, 'GPT-6.1 Terra', ev,
  )
  ev.push(opinion.error ? `Second opinion send rejected: ${JSON.stringify(opinion.error)}` : `Second opinion started run ${opinion.runId}`)
  if (opinion.runId) {
    // The folder as the opinion run starts in it, before the run writes anything of its own.
    const atStart = folderListing(join(HOME, 'comparisons', opinion.runId))
    writeFileSync(join(HOME, 'opinion-folder-at-start.json'), JSON.stringify(atStart))
    ev.push(`Second opinion folder at start: ${JSON.stringify(atStart)}`)
  }
  ev.push(`Screenshot after the second opinion send: ${await shot(page, 'plan3-09-opinion-sent')}`)
  const review = await sendComparison(
    page, g.id, () => item.getByRole('button', { name: /^review$/i }).click(), /^review$/i, /^request review$/i, 'GPT-6.1 Terra', ev,
  )
  ev.push(review.error ? `Review send rejected: ${JSON.stringify(review.error)}` : `Review started run ${review.runId}`)
  const rows = comparisonRows(g.id)
  ev.push(`comparisons rows: ${JSON.stringify(rows.map((r) => ({ kind: r.kind, runId: r.runId, folder: r.folder, target: r.targetKind })))}`)
  const settled: Run[] = []
  for (const r of rows) {
    const { run: s, approvals: a } = await settleAllowing(page, g.id, new Set((await runsFor(page, g.id)).map((x) => x.id).filter((id) => id !== r.runId)))
    settled.push(s)
    ev.push(`${r.kind} run ${s.id}: status=${s.status} provider=${s.provider} model=${s.model} thread=${s.nativeRef} error=${s.error}${a ? `; ${a} approval(s) allowed` : ''}`)
  }
  await quit(l)
  record(
    '9',
    run.status === 'idle' && answer.includes(SENTINEL) && fileText !== '(missing)' && !opinion.error && !review.error &&
      rows.length === 2 && settled.every((s) => s.status === 'idle' && s.provider === 'codex' && s.model === 'gpt-6.1-terra')
      ? 'PASS'
      : 'FAIL',
    ev,
  )
}

async function step10(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  await openTab(page, CMP)
  const g = await goal(page, CMP)
  const rows = comparisonRows(g.id)
  const op = rows.find((r) => r.kind === 'second_opinion')
  const rv = rows.find((r) => r.kind === 'review')
  if (!op || !rv) throw new Error(`Expected a second opinion and a review, found ${JSON.stringify(rows.map((r) => r.kind))}`)
  const opMsg = firstUserMessage(op.runId)
  const rvMsg = firstUserMessage(rv.runId)
  ev.push(`Second opinion first user message: ${JSON.stringify(opMsg)}`)
  ev.push(`Review first user message: ${JSON.stringify(rvMsg)}`)
  const sentinelOk = !opMsg.includes(SENTINEL) && rvMsg.includes(SENTINEL)
  ev.push(`Sentinel ${SENTINEL}: in the second opinion message: ${opMsg.includes(SENTINEL)}; in the review message: ${rvMsg.includes(SENTINEL)}`)

  // The opinion answers the same question, so it may write its own answer.md: the checks are that the first answer's
  // file was not there when it started, is not among the copied sources, and is not what is there now.
  const expected = join(HOME, 'comparisons', op.runId)
  const startFile = join(HOME, 'opinion-folder-at-start.json')
  const atStart = existsSync(startFile) ? (JSON.parse(readFileSync(startFile, 'utf8')) as string[]) : null
  const listing = folderListing(expected)
  const originalSha = sha256(join(g.homeFolder, 'answer.md'))
  const own = join(expected, 'answer.md')
  const ownSha = existsSync(own) ? sha256(own) : null
  const isFresh = realpathSync(op.folder) === realpathSync(expected)
  const noAnswer =
    isFresh && atStart !== null && !atStart.some((p) => p.endsWith('answer.md')) &&
    !listing.some((p) => p.startsWith('/sources/') && p.endsWith('answer.md')) && ownSha !== originalSha
  ev.push(`Second opinion folder ${op.folder}; is <ORBIT_HOME>/comparisons/<runId>: ${isFresh}`)
  ev.push(`At start: ${JSON.stringify(atStart)}; now: ${JSON.stringify(listing)}`)
  ev.push(`The first answer's answer.md (sha256 ${originalSha}) absent at start and from sources/, and any answer.md there now is the opinion's own (sha256 ${ownSha}): ${noAnswer}`)

  // The panel: both comparisons with their results.
  const panel = page.getByRole('list', { name: 'Comparisons' })
  await panel.waitFor({ timeout: 15_000 })
  const blocks = panel.getByRole('article')
  const titles = await blocks.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
  const opAnswer = finalAnswerText(op.runId) ?? ''
  const rvAnswer = finalAnswerText(rv.runId) ?? ''
  const opRight = panel.getByRole('group', { name: 'Second opinion' })
  const rvRight = panel.getByRole('group', { name: 'Review' })
  const opShown = (await opRight.innerText()).includes(opAnswer.split('\n')[0]!.slice(0, 60))
  const findings = await rvRight.getByRole('group', { name: 'Findings' }).getByRole('checkbox').count()
  ev.push(`Panel blocks: ${JSON.stringify(titles)}`)
  ev.push(`Second opinion answer: ${JSON.stringify(opAnswer)}; shown in the panel: ${opShown}`)
  ev.push(`Review answer: ${JSON.stringify(rvAnswer)}; finding checkboxes in the panel: ${findings}`)
  await page.getByRole('heading', { name: 'Comparisons' }).scrollIntoViewIfNeeded()
  await sleep(500)
  ev.push(`Screenshot of the Comparisons panel: ${await shot(page, 'plan3-10-comparisons')}`)
  await quit(l)
  record('10', sentinelOk && noAnswer && titles.length === 2 && opShown && findings >= 1 ? 'PASS' : 'FAIL', ev)
}

async function step11(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  await openTab(page, CMP)
  const g = await goal(page, CMP)
  const file = realpathSync(join(g.homeFolder, 'answer.md'))
  const preEdit = sha256(file)
  const preText = readFileSync(file, 'utf8')
  ev.push(`answer.md sha256 before the review: ${preEdit}`)

  const review = await sendComparison(
    page, g.id, () => page.getByRole('button', { name: /^review answer\.md$/i }).click(), /^review$/i, /^request review$/i, 'GPT-6.1 Terra', ev,
  )
  if (!review.runId) throw new Error(`File review send rejected: ${review.error}`)
  const row = comparisonRows(g.id).find((r) => r.runId === review.runId)!
  ev.push(`File review row: ${JSON.stringify(row)}`)
  const rvMsg = firstUserMessage(row.runId)
  ev.push(`File review first user message: ${JSON.stringify(rvMsg)}`)
  const before = new Set((await runsFor(page, g.id)).map((x) => x.id).filter((id) => id !== row.runId))
  const { run: rv } = await settleAllowing(page, g.id, before)
  ev.push(`File review run ${rv.id}: status=${rv.status} model=${rv.model} thread=${rv.nativeRef} error=${rv.error}`)
  ev.push(`File review answer: ${JSON.stringify(finalAnswerText(rv.id))}`)
  const reviewed = join(HOME, 'comparisons', rv.id, 'reviewed', 'answer.md')
  const snapOk =
    row.targetSha256 === preEdit && !!row.snapshotPath && sha256(row.snapshotPath) === preEdit &&
    existsSync(reviewed) && sha256(reviewed) === preEdit
  ev.push(`target_sha256 equals the pre-edit hash; snapshot ${row.snapshotPath} and reviewed/answer.md hash to it: ${snapOk}`)

  // Edit the file by hand, then refresh the goal view by leaving and reopening the tab.
  appendFileSync(file, '4. Added by hand after the review.\n')
  ev.push(`Appended a line to ${file}; new sha256 ${sha256(file)}`)
  await openTab(page, 'Home')
  await openTab(page, CMP)
  const block = page.getByRole('article', { name: 'Review of answer.md' })
  const original = block.getByRole('group', { name: 'Original' })
  const tagAfterEdit = await original.getByText('Changed since review').isVisible().catch(() => false)
  ev.push(`After the hand edit and a reload of the goal view, the panel shows "Changed since review": ${tagAfterEdit}`)
  await block.scrollIntoViewIfNeeded()
  await sleep(500)
  ev.push(`Screenshot after the hand edit: ${await shot(page, 'plan3-11-changed')}`)

  // Adopt the first finding.
  const boxes = block.getByRole('group', { name: 'Findings' }).getByRole('checkbox')
  const count = await boxes.count()
  ev.push(`Finding checkboxes: ${count}`)
  const beforeAdopt = new Set((await runsFor(page, g.id)).map((x) => x.id))
  await boxes.first().click()
  await block.getByRole('button', { name: /^adopt selected$/i }).click()
  const { run: adopted, approvals } = await settleAllowing(page, g.id, beforeAdopt)
  const adoptMsg = firstUserMessage(adopted.id)
  const adoptRow = db((d) => d.prepare("SELECT c.kind, c.source_run_id AS sourceRunId, c.target_sha256 AS sha FROM comparisons c JOIN runs r ON r.step_id = c.step_id WHERE r.id = ?").get(adopted.id) as { kind: string; sourceRunId: string; sha: string } | undefined)
  ev.push(`Adopt run ${adopted.id}: status=${adopted.status} provider=${adopted.provider} model=${adopted.model} folder=${adopted.folder} error=${adopted.error}${approvals ? `; ${approvals} approval(s) allowed` : ''}`)
  ev.push(`Adopt comparisons row: ${JSON.stringify(adoptRow)}`)
  ev.push(`Adopt first user message: ${JSON.stringify(adoptMsg)}`)
  const namesHash = adoptMsg.includes(`SHA-256 ${preEdit}`)
  ev.push(`Adopt message names the reviewed hash ${preEdit}: ${namesHash}`)
  const afterSha = sha256(file)
  const differs = afterSha !== preEdit
  ev.push(`answer.md after the adopt run (sha256 ${afterSha}, differs from the reviewed version: ${differs}): ${JSON.stringify(readFileSync(file, 'utf8'))}`)

  await sleep(1000)
  const tagAfter = await original.getByText('Changed since review').isVisible().catch(() => false)
  const snapText = await original.getByRole('region', { name: 'Reviewed snapshot' }).innerText().catch(() => '')
  const snapIsReviewed = snapText.trim() === preText.trim()
  const adoptedNote = await block.getByText('Adopted as a new step').isVisible().catch(() => false)
  // The tag follows the file: shown exactly when the file on disk no longer is the reviewed version.
  ev.push(`Panel after adopt: "Changed since review" shown: ${tagAfter} (expected ${differs}); snapshot text equals the reviewed bytes: ${snapIsReviewed}; "Adopted as a new step" shown: ${adoptedNote}`)
  await block.scrollIntoViewIfNeeded()
  await sleep(500)
  ev.push(`Screenshot of the file review after the edit and adopt: ${await shot(page, 'plan3-11-adopted')}`)
  await quit(l)
  record(
    '11',
    snapOk && rv.status === 'idle' && tagAfterEdit && count >= 1 && adopted.status === 'idle' && adopted.provider === SOURCE &&
      adoptRow?.kind === 'adopt' && adoptRow.sourceRunId === rv.id && namesHash && tagAfter === differs && snapIsReviewed && adoptedNote
      ? 'PASS'
      : 'FAIL',
    ev,
  )
}

// ---------- plan 4 steps (recovery and search) ----------

const REC = 'Recovery'
const DELIVERY_A = 'Delivery A'
const DELIVERY_B = 'Delivery B'
const FINDABLE = 'Findable'
const FINDABLE_FILE = 'quarterly-pricing-notes.md'
const FINDABLE_DECISION = 'Use the Lattice vendor for the pilot.'

interface ProviderTurn {
  status: string
  userText: string | null
}

/**
 * The provider's own record of a session's turns, read the way Orbit reads it: Codex through `thread/read` on this
 * script's own app-server, Claude from its transcript. Read only.
 */
async function providerTurns(provider: string, nativeRef: string): Promise<ProviderTurn[] | null> {
  if (provider === 'claude') {
    const { readClaudeHistory } = await import('../src/main/providers/claude/history.ts')
    const h = await readClaudeHistory(nativeRef)
    return h ? h.turns.map((t) => ({ status: t.status, userText: t.userText })) : null
  }
  const rpc = new CodexRpc()
  try {
    await rpc.init()
    const res = await rpc.request<{
      thread: { turns: { status: string; items: { type: string; content?: { type: string; text?: string }[] }[] }[] }
    }>('thread/read', { threadId: nativeRef, includeTurns: true })
    return res.thread.turns.map((t) => ({
      status: t.status,
      userText:
        t.items
          .filter((i) => i.type === 'userMessage')
          .map((i) => (i.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('\n'))
          .pop() ?? null,
    }))
  } finally {
    rpc.close()
  }
}

const turnsSummary = (turns: ProviderTurn[] | null) =>
  turns ? JSON.stringify(turns.map((t) => ({ status: t.status, userText: (t.userText ?? '').slice(0, 60) }))) : 'null (no record)'

/** Starts a run on the acceptance source from the goal's composer (a new run when the goal already has one). */
const startSource = (page: Page, prompt: string): Promise<void> => startOn(page, SOURCE, SOURCE_MODEL, prompt)

/** Starts a run on `provider` with `modelLabel` from the goal's composer (a new run when the goal already has one). */
async function startOn(page: Page, provider: 'claude' | 'codex', modelLabel: string, prompt: string): Promise<void> {
  const newRun = page.getByRole('button', { name: 'New run', exact: true })
  if (await newRun.isVisible()) await newRun.click()
  await pickModel(page, page, modelLabel)
  await page.getByLabel('Message').fill(prompt)
  await page.getByRole('button', { name: new RegExp(`^start with ${provider}$`, 'i') }).click()
}

/**
 * Simulates a crash: SIGKILL to the Electron main process this driver launched, nothing else. Returns the pids of
 * the app's descendants at the moment of the kill, for the leftover check.
 */
function crash(l: Launched): number[] {
  const kids = descendants(l.pid)
  openApps.delete(l.app)
  process.kill(l.pid, 'SIGKILL')
  return kids
}

/** Kills whichever of `pids` (descendants of an app this driver launched) are still alive. */
function killLeftovers(pids: number[]): number[] {
  const left = pids.filter(alive)
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
  return left
}

/** Opens the database for writing, only while no app is running on this home. */
function dbWrite<T>(fn: (d: DatabaseSync) => T): T {
  if (openApps.size) throw new Error('An app is still running on this ORBIT_HOME')
  const d = new DatabaseSync(join(HOME, 'orbit.db'))
  try {
    return fn(d)
  } finally {
    d.close()
  }
}

const runRow = (runId: string) =>
  db((d) => d.prepare('SELECT status, error, native_ref AS nativeRef FROM runs WHERE id = ?').get(runId) as { status: string; error: string | null; nativeRef: string | null })

const runCount = () => db((d) => (d.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n)

/** What the run's work log item says, as Chad reads it. */
const runItemText = (page: Page, runId: string) => page.locator(`[id="run-${runId}"]`).innerText().catch(() => '(run not shown)')

async function step12(): Promise<void> {
  const ev: string[] = []
  const tag = 'RECOVERY-LONG'
  const long = (file: string) =>
    `Run the shell command \`sleep 30\`. After it finishes, create the file ${file} containing the single line: ${file} done. ` +
    `Then reply with one short sentence that ends with the word ${tag}.`
  let ok = true

  // A. Crash mid-turn: SIGKILL the Electron main process while the turn runs.
  let l = await launch()
  await createGoal(l.page, REC)
  await openTab(l.page, REC)
  const g = await goal(l.page, REC)
  await startSource(l.page, long('crash.md'))
  ev.push(`A. Started ${SOURCE} (${SOURCE_MODEL}) run in ${REC}: ${JSON.stringify(long('crash.md'))}`)
  const a = await waitFor('crash run', async () => (await runsFor(l.page, g.id))[0])
  await waitFor('turn under way', async () => eventsOf(a.id).some((e) => e.type === 'tool.started'), 180_000)
  const aRef = (await runsFor(l.page, g.id))[0]!.nativeRef
  const kids = crash(l)
  ev.push(`A. SIGKILL to Electron main ${l.pid} mid-turn (events: ${eventTypes(a.id)}); its descendants then: ${kids.map((p) => `${p} ${args(p).slice(0, 60)}`).join('; ')}`)
  // The turn would run on under its keeper (Claude) or Orbit's app-server (Codex), which step 17 covers: here they are
  // lost too, so the relaunch has nothing to take back and the recovery from the provider record is what runs.
  const lostA = await loseTurnProcesses(a.id)
  ev.push(`A. Lost what the turn lived in, by recorded pid: ${pidsLine(lostA)}`)
  await sleep(3000)
  const survivors = kids.filter(alive)
  ev.push(`A. Still alive 3s after the kill: ${survivors.length ? survivors.map((p) => `${p} ${args(p).slice(0, 60)}`).join('; ') : 'none'}`)
  if (survivors.length) {
    // An orphaned CLI could still finish the turn: give it the rest of the sleep, then clean up what is left.
    await waitFor('orphans to exit', async () => !survivors.some(alive) || null, 60_000).catch(() => null)
    ev.push(`A. Leftover descendants killed after waiting: ${JSON.stringify(killLeftovers(survivors))}`)
  }
  ev.push(`A. Stored run after the crash: ${JSON.stringify(runRow(a.id))}`)
  const aTurnsBefore = aRef ? await providerTurns(SOURCE, aRef) : null
  ev.push(`A. Provider record before relaunch (${aRef}): ${turnsSummary(aTurnsBefore)}`)
  const runsBefore = runCount()

  l = await launch()
  await openTab(l.page, REC)
  const aAfter = (await runsFor(l.page, g.id)).find((r) => r.id === a.id)!
  const aTurnsAfter = aRef ? await providerTurns(SOURCE, aRef) : null
  const aText = await runItemText(l.page, a.id)
  const aEvents = eventTypes(a.id)
  const aRecovered = eventsOf(a.id).some((e) => (JSON.parse(e.payload) as { recovered?: boolean }).recovered === true)
  const resumeCmd = SOURCE === 'codex' ? `codex resume ${aRef}` : `claude --resume ${aRef}`
  const aManual = aText.includes('Interrupted when Orbit closed') && aText.includes('Continue below to resume this session') && aText.includes(resumeCmd)
  const aShownRecovered = aText.includes('Recovered after restart')
  ev.push(`A. After relaunch: run status=${aAfter.status} error=${JSON.stringify(aAfter.error)}; runs in the database ${runsBefore} -> ${runCount()}; events: ${aEvents}`)
  ev.push(`A. Provider record after relaunch: ${turnsSummary(aTurnsAfter)}; turns before/after: ${aTurnsBefore?.length}/${aTurnsAfter?.length}`)
  ev.push(`A. Run log shows the manual step with "${resumeCmd}": ${aManual}; shows "Recovered after restart": ${aShownRecovered}`)
  ev.push(`A. Run log text: ${JSON.stringify(aText)}`)
  await l.page.locator(`[id="run-${a.id}"]`).scrollIntoViewIfNeeded()
  ev.push(`A. Screenshot: ${await shot(l.page, 'plan4-12-crash-relaunched')}`)
  const aOk =
    runCount() === runsBefore && aTurnsAfter?.length === aTurnsBefore?.length &&
    ((aAfter.status === 'interrupted' && aManual && !aRecovered) || (aAfter.status === 'idle' && aRecovered && aShownRecovered))
  ev.push(`A. No duplicate run, nothing sent, and either recovered or interrupted with the manual step: ${aOk}`)
  ok &&= aOk

  // B. Clean quit mid-turn (app.close), then relaunch after the turn would have finished.
  await startSource(l.page, long('quit.md'))
  const b = await waitFor('quit run', async () => (await runsFor(l.page, g.id)).find((r) => r.id !== a.id))
  await waitFor('turn under way', async () => eventsOf(b.id).some((e) => e.type === 'tool.started'), 180_000)
  const bRef = (await runsFor(l.page, g.id)).find((r) => r.id === b.id)!.nativeRef
  ev.push(`B. Started a second run ${b.id} (${bRef}) with the same long instruction for quit.md; quitting cleanly mid-turn (events: ${eventTypes(b.id)})`)
  await quit(l)
  ev.push(`B. Stored run after the quit: ${JSON.stringify(runRow(b.id))}`)
  // As in A: the quit lets the turn go on, so losing it is simulated, by recorded pid.
  const lostB = await loseTurnProcesses(b.id)
  ev.push(`B. Lost what the turn lived in, by recorded pid: ${pidsLine(lostB)}`)
  await sleep(45_000)
  const bTurnsBefore = bRef ? await providerTurns(SOURCE, bRef) : null
  ev.push(`B. Provider record 45s after the quit: ${turnsSummary(bTurnsBefore)}; quit.md exists: ${existsSync(join(g.homeFolder, 'quit.md'))}`)
  const runsBeforeB = runCount()
  l = await launch()
  await openTab(l.page, REC)
  const bAfter = (await runsFor(l.page, g.id)).find((r) => r.id === b.id)!
  const bText = await runItemText(l.page, b.id)
  const bRecovered = eventsOf(b.id).some((e) => (JSON.parse(e.payload) as { recovered?: boolean }).recovered === true)
  const bTurnsAfter = bRef ? await providerTurns(SOURCE, bRef) : null
  ev.push(`B. After relaunch: run status=${bAfter.status} error=${JSON.stringify(bAfter.error)}; recovered message stored: ${bRecovered}; runs ${runsBeforeB} -> ${runCount()}; provider turns ${bTurnsBefore?.length} -> ${bTurnsAfter?.length}`)
  ev.push(`B. Run log text: ${JSON.stringify(bText)}`)
  await l.page.locator(`[id="run-${b.id}"]`).scrollIntoViewIfNeeded()
  ev.push(`B. Screenshot: ${await shot(l.page, 'plan4-12-quit-relaunched')}`)
  const lastB = bTurnsBefore?.at(-1)
  // Recovered exactly when the record's turn completed; otherwise interrupted with the manual step.
  const bOk =
    runCount() === runsBeforeB && bTurnsAfter?.length === bTurnsBefore?.length &&
    (lastB?.status === 'completed'
      ? bAfter.status === 'idle' && bRecovered && bText.includes('Recovered after restart')
      : bAfter.status === 'interrupted' && !bRecovered && bText.includes('Interrupted when Orbit closed'))
  ev.push(`B. Outcome follows the provider record (last turn ${lastB?.status}), no duplicate, nothing sent: ${bOk}`)
  ok &&= bOk
  await quit(l)

  // C. A turn that completed while Orbit was down. Codex turns die with their app-server, so this is simulated:
  // a run that finished is rewound in the database to the moment after its message was sent (its answer and
  // turn end never stored, status running), as if Orbit had crashed while the provider finished.
  l = await launch()
  await openTab(l.page, REC)
  const quick = `Reply with one short sentence that ends with the word ${tag}-C.`
  await startSource(l.page, quick)
  const c = await waitFor('quick run', async () => (await runsFor(l.page, g.id)).find((r) => r.id !== a.id && r.id !== b.id))
  const cDone = await waitRunSettled(l.page, g.id, c.id, 300_000)
  const answer = finalAnswerText(c.id)
  ev.push(`C. Run ${c.id} (${cDone.nativeRef}) settled ${cDone.status}; stored answer: ${JSON.stringify(answer)}`)
  await quit(l)
  const userSeq = db((d) =>
    (d.prepare("SELECT MAX(seq) AS s FROM events WHERE run_id = ? AND type = 'message' AND json_extract(payload, '$.role') = 'user'").get(c.id) as { s: number }).s,
  )
  const dropped = dbWrite((d) => {
    const n = d.prepare("DELETE FROM events WHERE run_id = ? AND seq > ? AND type NOT IN ('run.started', 'heartbeat')").run(c.id, userSeq).changes
    d.prepare("UPDATE runs SET status = 'running', error = NULL, has_output = 0, ended_at = NULL WHERE id = ?").run(c.id)
    return n
  })
  ev.push(`C. Rewound run ${c.id}: dropped ${dropped} events after its user message (seq ${userSeq}), status set to running`)
  const cTurnsBefore = cDone.nativeRef ? await providerTurns(SOURCE, cDone.nativeRef) : null
  const runsBeforeC = runCount()
  l = await launch()
  await openTab(l.page, REC)
  const cAfter = (await runsFor(l.page, g.id)).find((r) => r.id === c.id)!
  const recoveredText = eventsOf(c.id)
    .map((e) => JSON.parse(e.payload) as { type: string; recovered?: boolean; text?: string })
    .find((e) => e.type === 'message' && e.recovered)?.text
  const cText = await runItemText(l.page, c.id)
  const cTurnsAfter = cDone.nativeRef ? await providerTurns(SOURCE, cDone.nativeRef) : null
  const gAfter = await goal(l.page, REC)
  ev.push(`C. After relaunch: run status=${cAfter.status} hasOutput=${cAfter.hasOutput}; recovered message: ${JSON.stringify(recoveredText)}; goal status ${gAfter.status}; runs ${runsBeforeC} -> ${runCount()}; provider turns ${cTurnsBefore?.length} -> ${cTurnsAfter?.length}`)
  ev.push(`C. Run log text: ${JSON.stringify(cText)}`)
  await l.page.locator(`[id="run-${c.id}"]`).scrollIntoViewIfNeeded()
  ev.push(`C. Screenshot: ${await shot(l.page, 'plan4-12-recovered')}`)
  const cOk =
    cAfter.status === 'idle' && cAfter.hasOutput && recoveredText === answer && cText.includes('Recovered after restart') &&
    runCount() === runsBeforeC && cTurnsAfter?.length === cTurnsBefore?.length
  ev.push(`C. Recovered from the provider record with the same answer, labeled, nothing sent: ${cOk}`)
  ok &&= cOk
  await quit(l)
  record('12', ok ? 'PASS' : 'FAIL', ev)
}

async function step13(): Promise<void> {
  const ev: string[] = []
  const resent = 'Reply with the single word RESENT-ONCE.'
  const dismissed = 'Reply with the single word NEVER-SENT.'
  // Two idle runs whose sessions exist, one per goal.
  let l = await launch()
  const made: { goal: Goal; run: Run }[] = []
  for (const title of [DELIVERY_A, DELIVERY_B]) {
    await createGoal(l.page, title)
    await openTab(l.page, title)
    const g = await goal(l.page, title)
    await startSource(l.page, `Reply with the single word ready for ${title}.`)
    const run = await waitFor('run', async () => (await runsFor(l.page, g.id))[0])
    const settled = await waitRunSettled(l.page, g.id, run.id, 300_000)
    ev.push(`${title}: run ${settled.id} (${settled.nativeRef}) settled ${settled.status}`)
    made.push({ goal: g, run: settled })
  }
  await quit(l)

  // The crash window: the message is stored and the run is running, but nothing reached the CLI.
  const [A, B] = made as [{ goal: Goal; run: Run }, { goal: Goal; run: Run }]
  const before: Record<string, number> = {}
  for (const [x, text] of [[A, resent], [B, dismissed]] as const) {
    before[x.run.id] = (await providerTurns(SOURCE, x.run.nativeRef!))?.length ?? -1
    dbWrite((d) => {
      const now = Date.now()
      const seq = (d.prepare('SELECT MAX(seq) + 1 AS s FROM events WHERE run_id = ?').get(x.run.id) as { s: number }).s
      d.prepare('INSERT INTO events(run_id, seq, type, payload, at) VALUES(?,?,?,?,?)').run(
        x.run.id, seq, 'message', JSON.stringify({ type: 'message', role: 'user', text, final: true }), now,
      )
      d.prepare("UPDATE runs SET status = 'running', error = NULL, last_event_at = ? WHERE id = ?").run(now, x.run.id)
    })
    ev.push(`${x.goal.title}: stored user message ${JSON.stringify(text)} and status running while closed; provider turns before relaunch: ${before[x.run.id]}`)
  }

  l = await launch()
  const { page } = l
  let ok = true
  for (const x of [A, B]) {
    await openTab(page, x.goal.title)
    const text = await runItemText(page, x.run.id)
    const turns = await providerTurns(SOURCE, x.run.nativeRef!)
    const shown = text.includes('Orbit cannot confirm this was delivered')
    const row = runRow(x.run.id)
    ev.push(`${x.goal.title} after relaunch: run ${JSON.stringify(row)}; events: ${eventTypes(x.run.id)}; "Orbit cannot confirm this was delivered" shown: ${shown}; provider turns ${before[x.run.id]} -> ${turns?.length}`)
    ok &&= shown && turns?.length === before[x.run.id] && eventsOf(x.run.id).filter((e) => e.type === 'delivery.uncertain').length === 1
  }
  await openTab(page, DELIVERY_A)
  await page.locator(`[id="run-${A.run.id}"]`).scrollIntoViewIfNeeded()
  ev.push(`Screenshot of the uncertain delivery: ${await shot(page, 'plan4-13-delivery-uncertain')}`)

  // Send again, double-clicked: exactly one send.
  const runsBefore = runCount()
  await page.getByRole('button', { name: /^send again$/i }).dblclick()
  const aSettled = await waitFor(
    'resend to settle',
    async () => {
      const r = (await runsFor(page, A.goal.id)).find((x) => x.id === A.run.id)
      return r && r.status !== 'starting' && r.status !== 'running' && eventsOf(A.run.id).some((e) => e.type === 'delivery.resolved') ? r : null
    },
    300_000,
  )
  const aTurns = await providerTurns(SOURCE, A.run.nativeRef!)
  const aSentTurns = (aTurns ?? []).filter((t) => (t.userText ?? '').includes('RESENT-ONCE'))
  const aEvents = eventsOf(A.run.id)
  const userMsgs = aEvents.filter((e) => e.type === 'message' && (JSON.parse(e.payload) as { role?: string; text?: string }).text === resent).length
  ev.push(`Send again (double-clicked): run ${aSettled.status}; events: ${eventTypes(A.run.id)}`)
  ev.push(`Provider turns ${before[A.run.id]} -> ${aTurns?.length}; turns carrying the message: ${aSentTurns.length} (${turnsSummary(aSentTurns)}); stored copies of the message: ${userMsgs}; delivery.resolved: ${aEvents.filter((e) => e.type === 'delivery.resolved').length}; answer: ${JSON.stringify(finalAnswerText(A.run.id))}; runs ${runsBefore} -> ${runCount()}`)
  const aNoActions = (await page.getByRole('button', { name: /^send again$/i }).count()) === 0
  ev.push(`Screenshot after Send again: ${await shot(page, 'plan4-13-sent-again')}`)
  ok &&=
    aSettled.status === 'idle' && aTurns?.length === before[A.run.id]! + 1 && aSentTurns.length === 1 && userMsgs === 2 &&
    aEvents.filter((e) => e.type === 'delivery.resolved').length === 1 && aNoActions && runCount() === runsBefore

  // Dismiss on the other: resolved, nothing sent.
  await openTab(page, DELIVERY_B)
  await page.getByRole('button', { name: /^dismiss$/i }).click()
  await waitFor('dismiss resolved', async () => eventsOf(B.run.id).some((e) => e.type === 'delivery.resolved') || null, 15_000)
  await sleep(3000)
  const bTurns = await providerTurns(SOURCE, B.run.nativeRef!)
  const bRow = runRow(B.run.id)
  const bGone = (await page.getByRole('button', { name: /^dismiss$/i }).count()) === 0
  ev.push(`Dismiss: run ${JSON.stringify(bRow)}; events: ${eventTypes(B.run.id)}; provider turns ${before[B.run.id]} -> ${bTurns?.length}; buttons gone: ${bGone}`)
  ev.push(`Screenshot after Dismiss: ${await shot(page, 'plan4-13-dismissed')}`)
  ok &&= bTurns?.length === before[B.run.id] && bRow.status === 'interrupted' && bGone
  await quit(l)
  record('13', ok ? 'PASS' : 'FAIL', ev)
}

/** Opens search with Cmd+K, types the query, and returns the result groups' labels and option texts. */
async function searchFor(page: Page, query: string): Promise<{ groups: string[]; options: string[] }> {
  await page.keyboard.press('Meta+K')
  const input = page.getByRole('combobox', { name: 'Search' })
  await input.waitFor({ timeout: 5_000 })
  await input.fill(query)
  const list = page.getByRole('listbox', { name: 'Results' })
  await waitFor(`results for ${query}`, async () => (await list.getByRole('option').count()) > 0 || null, 10_000).catch(() => null)
  const groups = await list.getByRole('group').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? ''))
  const options = await list.getByRole('option').allInnerTexts()
  return { groups, options }
}

async function step14(): Promise<void> {
  const ev: string[] = []
  const l = await launch()
  const { page } = l
  await createGoal(page, FINDABLE)
  await openTab(page, FINDABLE)
  const g = await goal(page, FINDABLE)
  const prompt = `${SOURCE === 'claude' ? 'Use the Write tool to create' : 'Create the file'} ${FINDABLE_FILE} containing the single line: draft pricing notes. Then reply with the word done.`
  await startSource(page, prompt)
  const run = await waitFor('run', async () => (await runsFor(page, g.id))[0])
  const settled = await waitRunSettled(page, g.id, run.id, 300_000)
  const files = await waitFor('file version', async () => {
    const f = (await page.evaluate((id) => window.orbit.artifacts.current(id), g.id)) as { path: string }[]
    return f.some((x) => x.path.endsWith(`/${FINDABLE_FILE}`)) ? f : null
  }, 30_000).catch(() => [] as { path: string }[])
  ev.push(`Run ${settled.id} settled ${settled.status}; recorded files: ${JSON.stringify(files.map((f) => f.path))}`)
  await page.getByLabel('Record a decision').fill(FINDABLE_DECISION)
  await page.getByRole('button', { name: 'Record', exact: true }).click()
  await waitFor('decision', async () => (await decisionsOf(page, g.id)).find((d) => d.text === FINDABLE_DECISION), 10_000)
  ev.push(`Recorded the decision ${JSON.stringify(FINDABLE_DECISION)} through the UI`)

  // Close the goal's tab.
  await page.getByRole('tab', { name: new RegExp(FINDABLE) }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Close tab' }).click()
  const closed = await waitFor('tab closed', async () => ((await goal(page, FINDABLE)).tabOpen ? null : true), 10_000).catch(() => false)
  // The tab strip animates the tab out, so its absence is waited for.
  const offScreen = await waitFor('tab gone', async () => (await page.getByRole('tab', { name: new RegExp(FINDABLE) }).count()) === 0 || null, 5_000).catch(() => false)
  ev.push(`Closed the tab: goal tabOpen=${(await goal(page, FINDABLE)).tabOpen}; tab gone from the strip: ${offScreen}`)

  // By a file name.
  const byFile = await searchFor(page, 'quarterly-pricing')
  const fileHit = byFile.groups.includes(FINDABLE) && byFile.options.some((o) => o.includes('File') && o.includes(FINDABLE_FILE))
  ev.push(`Cmd+K "quarterly-pricing": groups ${JSON.stringify(byFile.groups)}; options ${JSON.stringify(byFile.options)}; file hit in ${FINDABLE}: ${fileHit}`)
  ev.push(`Screenshot: ${await shot(page, 'plan4-14-file-hit')}`)
  await page.keyboard.press('Escape')

  // By a decision, then open it.
  const byDecision = await searchFor(page, 'Lattice vendor')
  const decisionHit = byDecision.groups.includes(FINDABLE) && byDecision.options.some((o) => o.includes('Decision') && o.includes(FINDABLE_DECISION))
  ev.push(`Cmd+K "Lattice vendor": groups ${JSON.stringify(byDecision.groups)}; options ${JSON.stringify(byDecision.options)}; decision hit: ${decisionHit}`)
  ev.push(`Screenshot: ${await shot(page, 'plan4-14-decision-hit')}`)
  await page.keyboard.press('Enter')
  const reopened = await waitFor('tab reopened', async () => ((await goal(page, FINDABLE)).tabOpen ? true : null), 10_000).catch(() => false)
  await waitFor('goal view', () => page.getByRole('heading', { name: FINDABLE, level: 1 }).isVisible(), 10_000).catch(() => false)
  ev.push(`Enter on the decision reopened the goal: tabOpen=${reopened}`)
  await sleep(500)
  ev.push(`Screenshot of the opened goal with the decision highlighted: ${await shot(page, 'plan4-14-decision-opened')}`)

  // Mark done, close the tab again, and find it again.
  await page.getByRole('button', { name: /^mark done$/i, pressed: false }).first().click()
  const done = await waitFor('done', async () => ((await goal(page, FINDABLE)).status === 'done' ? true : null), 10_000).catch(() => false)
  await page.getByRole('tab', { name: new RegExp(FINDABLE) }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Close tab' }).click()
  await waitFor('tab closed again', async () => ((await goal(page, FINDABLE)).tabOpen ? null : true), 10_000).catch(() => false)
  ev.push(`Marked done: ${done}; tab closed again: ${!(await goal(page, FINDABLE)).tabOpen}`)
  const afterDone = await searchFor(page, FINDABLE_FILE)
  const doneLabel = `${FINDABLE}, done`
  const stillFile = afterDone.groups.includes(doneLabel) && afterDone.options.some((o) => o.includes(FINDABLE_FILE))
  const doneTag = await page.getByRole('listbox', { name: 'Results' }).getByRole('group', { name: doneLabel }).getByText('Done', { exact: true }).isVisible().catch(() => false)
  ev.push(`Cmd+K "${FINDABLE_FILE}" after done: groups ${JSON.stringify(afterDone.groups)}; options ${JSON.stringify(afterDone.options)}; found with the done label: ${stillFile}; Done tag shown: ${doneTag}`)
  ev.push(`Screenshot: ${await shot(page, 'plan4-14-done-found')}`)
  await page.keyboard.press('Escape')
  const afterDoneDecision = await searchFor(page, 'Lattice')
  const stillDecision = afterDoneDecision.groups.includes(doneLabel) && afterDoneDecision.options.some((o) => o.includes(FINDABLE_DECISION))
  ev.push(`Cmd+K "Lattice" after done: groups ${JSON.stringify(afterDoneDecision.groups)}; decision still found: ${stillDecision}`)
  await page.keyboard.press('Escape')
  await quit(l)
  record('14', settled.status === 'idle' && files.length > 0 && closed && offScreen && fileHit && decisionHit && reopened && done && stillFile && doneTag && stillDecision ? 'PASS' : 'FAIL', ev)
}

// ---------- plan 5 steps (outside sessions) ----------

const OUT_A = 'Outside A'
const OUT_B = 'Outside B'
const OUT_DIR = join(HOME, 'outside')
/** Stand-ins for ~/.claude/projects and Claude desktop's session metadata: the app under test reads only these. */
const OUT_CLAUDE_PROJECTS = join(OUT_DIR, 'claude-projects')
const OUT_CLAUDE_DESKTOP = join(OUT_DIR, 'claude-desktop')
/** The folder of an outside Codex thread no goal owns (step 16 archives it while it is still new). */
const OUT_SCRATCH = join(OUT_DIR, 'scratch')
const OUT_STATE = join(HOME, 'outside-threads.json')
const OUT_MODEL = 'gpt-6.1-terra'
const OUT_CODEX_WORD = 'OUTSIDE-CODEX'
const OUT_CONTINUE_WORD = 'OUTSIDE-CONTINUED'
/** Goal home folders are <ORBIT_HOME>/projects/<slug>; checked against the app's own value once the goals exist. */
const outHome = (title: string) => join(HOME, 'projects', title.toLowerCase().replace(/[^a-z0-9]+/g, '-'))

interface OutsideState {
  claude: string | null
  /** The thread filed under Outside B. */
  filed: string | null
  /** The thread in the scratch folder, archived in step 16. */
  scratch: string | null
  /** Every Codex thread these steps created, archived at the end. */
  created: string[]
}
const outState = (): OutsideState =>
  existsSync(OUT_STATE) ? (JSON.parse(readFileSync(OUT_STATE, 'utf8')) as OutsideState) : { claude: null, filed: null, scratch: null, created: [] }
const saveOutState = (st: OutsideState) => writeFileSync(OUT_STATE, JSON.stringify(st, null, 2))

/**
 * The env every plan 5 launch gets, so the app never lists Chad's real sessions: Claude listing reads temp folders,
 * and the Codex listing asks thread/list for these three folders only (ORBIT_OUTSIDE_CODEX_CWD, a cwd filter).
 */
const outsideEnv = (): Record<string, string> => ({
  ORBIT_OUTSIDE_WATCH: '1',
  CLAUDE_PROJECTS_DIR: OUT_CLAUDE_PROJECTS,
  CLAUDE_DESKTOP_SESSIONS_DIR: OUT_CLAUDE_DESKTOP,
  ORBIT_OUTSIDE_CODEX_CWD: [outHome(OUT_A), outHome(OUT_B), OUT_SCRATCH].join(delimiter),
})

/**
 * Privacy gate before any screenshot: every stored outside session is one these steps made. Throws otherwise, so a
 * real session never reaches a screenshot or the evidence.
 */
function assertOnlyOurSessions(st: OutsideState): number {
  const ours = new Set([st.claude, ...st.created].filter(Boolean))
  const rows = db((d) => d.prepare('SELECT native_ref AS ref FROM external_sessions').all() as { ref: string }[])
  const foreign = rows.filter((r) => !ours.has(r.ref)).length
  if (foreign) throw new Error(`${foreign} outside session(s) not made by acceptance were listed; stopping before any screenshot`)
  return rows.length
}

/**
 * A Codex thread made outside Orbit: its own app-server with clientInfo.name "acceptance", one short turn on Terra in
 * `cwd`, read only sandbox. Waits for the turn to finish on the same app-server (a turn dies with its app-server).
 */
async function outsideCodexThread(cwd: string, prompt: string, st: OutsideState): Promise<{ id: string; turns: ProviderTurn[] }> {
  const rpc = new CodexRpc('acceptance')
  try {
    await rpc.init()
    const { thread } = await rpc.request<{ thread: { id: string } }>('thread/start', { cwd, model: OUT_MODEL, approvalPolicy: 'never', sandbox: 'read-only' })
    st.created.push(thread.id)
    saveOutState(st)
    await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: prompt, text_elements: [] }] })
    await waitFor(`outside turn on ${thread.id}`, async () => {
      const res = await rpc.request<{ thread: { turns: { status: string }[] } }>('thread/read', { threadId: thread.id, includeTurns: true })
      const last = res.thread.turns.at(-1)
      return last && last.status !== 'inProgress' && last.status !== 'in_progress' ? true : null
    }, 240_000)
  } finally {
    rpc.close()
  }
  const id = st.created.at(-1)!
  return { id, turns: (await providerTurns('codex', id)) ?? [] }
}

/** A scrubbed Claude Code transcript (placeholder text, fresh uuid, entrypoint cli) whose cwd is `cwd`. */
function outsideClaudeTranscript(cwd: string): string {
  const id = randomUUID()
  const dir = join(OUT_CLAUDE_PROJECTS, cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  mkdirSync(OUT_CLAUDE_DESKTOP, { recursive: true })
  const at = (s: number) => new Date(Date.now() - 600_000 + s * 1000).toISOString()
  const base = { cwd, sessionId: id, isSidechain: false, entrypoint: 'cli', version: '2.0.0', gitBranch: '' }
  const lines = [
    { ...base, type: 'user', uuid: randomUUID(), timestamp: at(0), message: { role: 'user', content: 'Placeholder: list the open questions in the outside notes.' } },
    { ...base, type: 'assistant', uuid: randomUUID(), timestamp: at(5), message: { id: 'msg_placeholder', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Placeholder answer: two open questions.' }], stop_reason: 'end_turn' } },
  ]
  writeFileSync(join(dir, `${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  return join(dir, `${id}.jsonl`)
}

const outsideRows = (page: Page) =>
  page.evaluate(() => window.orbit.outside.list()) as Promise<{ id: string; provider: string; title: string | null; firstMessage: string; folder: string | null; suggestion: { goalId: string; source: string } | null }[]>
const externalRuns = () => db((d) => (d.prepare("SELECT COUNT(*) AS n FROM runs WHERE origin = 'external'").get() as { n: number }).n)
const sessionRow = (ref: string) =>
  db((d) => d.prepare('SELECT state, run_id AS runId FROM external_sessions WHERE native_ref = ?').get(ref) as { state: string; runId: string | null } | undefined)
const outsideItem = (page: Page, line: string) => page.getByRole('list', { name: 'Outside sessions' }).getByRole('listitem', { name: line })

const OUT_CLAUDE_LINE = 'Placeholder: list the open questions in the outside notes.'
const OUT_CODEX_PROMPT = `Reply with one short sentence that ends with the word ${OUT_CODEX_WORD}. Do not run any commands.`
const OUT_SCRATCH_PROMPT = 'Reply with the single word scratch. Do not run any commands.'

async function step15(): Promise<void> {
  const ev: string[] = []
  const st = outState()
  for (const dir of [OUT_CLAUDE_PROJECTS, OUT_CLAUDE_DESKTOP, OUT_SCRATCH]) mkdirSync(dir, { recursive: true })

  // The goals first, with the listing already scoped, so even this launch lists nothing of Chad's.
  let l = await launch(outsideEnv())
  for (const title of [OUT_A, OUT_B]) await createGoal(l.page, title)
  const gA = await goal(l.page, OUT_A)
  const gB = await goal(l.page, OUT_B)
  if (gA.homeFolder !== outHome(OUT_A) || gB.homeFolder !== outHome(OUT_B)) {
    throw new Error(`Goal home folders ${gA.homeFolder}, ${gB.homeFolder} are not the scoped ${outHome(OUT_A)}, ${outHome(OUT_B)}`)
  }
  await quit(l)
  ev.push(`Goals ${OUT_A} (${gA.homeFolder}) and ${OUT_B} (${gB.homeFolder}); listing scoped by CLAUDE_PROJECTS_DIR=${OUT_CLAUDE_PROJECTS}, CLAUDE_DESKTOP_SESSIONS_DIR=${OUT_CLAUDE_DESKTOP}, ORBIT_OUTSIDE_CODEX_CWD=${outsideEnv()['ORBIT_OUTSIDE_CODEX_CWD']}`)

  // Outside Orbit: a scrubbed Claude transcript in A's folder, a real Codex thread in B's, one more in a scratch folder.
  const transcript = outsideClaudeTranscript(gA.homeFolder)
  st.claude = transcript.split('/').pop()!.replace(/\.jsonl$/, '')
  saveOutState(st)
  ev.push(`Claude transcript (Claude CLI login expired, so scrubbed): ${transcript}, session ${st.claude}, cwd ${gA.homeFolder}, entrypoint cli`)
  const filed = await outsideCodexThread(gB.homeFolder, OUT_CODEX_PROMPT, st)
  st.filed = filed.id
  saveOutState(st)
  ev.push(`Codex thread ${filed.id} made on its own app-server (clientInfo.name "acceptance", ${OUT_MODEL}, cwd ${gB.homeFolder}): ${turnsSummary(filed.turns)}`)
  const scratch = await outsideCodexThread(OUT_SCRATCH, OUT_SCRATCH_PROMPT, st)
  st.scratch = scratch.id
  saveOutState(st)
  ev.push(`Codex thread ${scratch.id} in ${OUT_SCRATCH} (no goal owns it): ${turnsSummary(scratch.turns)}`)

  // Orbit lists them with their suggestions; nothing is filed.
  l = await launch(outsideEnv())
  const { page } = l
  const rows = await waitFor('three outside rows', async () => {
    const r = await outsideRows(page)
    return r.length >= 3 ? r : null
  }, 120_000)
  const stored = assertOnlyOurSessions(st)
  const titles = new Map((await goals(page)).map((g) => [g.id, g.title]))
  const claudeRow = rows.find((r) => r.provider === 'claude')
  const codexRow = rows.find((r) => r.provider === 'codex' && r.firstMessage === OUT_CODEX_PROMPT)
  const scratchRow = rows.find((r) => r.provider === 'codex' && r.firstMessage === OUT_SCRATCH_PROMPT)
  const sug = (r?: { suggestion: { goalId: string; source: string } | null }) =>
    r?.suggestion ? `${r.suggestion.source}:${titles.get(r.suggestion.goalId)}` : 'none'
  ev.push(`Listed ${rows.length} (stored ${stored}, all made by acceptance): ${JSON.stringify(rows.map((r) => ({ provider: r.provider, line: r.title ?? r.firstMessage, folder: r.folder, suggestion: sug(r) })))}`)
  await openTab(page, 'Home')
  const aText = claudeRow ? await outsideItem(page, claudeRow.title ?? claudeRow.firstMessage).innerText() : ''
  const bText = codexRow ? await outsideItem(page, codexRow.title ?? codexRow.firstMessage).innerText() : ''
  const sameA = aText.includes(`Same folder as ${OUT_A}`)
  const sameB = bText.includes(`Same folder as ${OUT_B}`)
  ev.push(`Board rows: Claude "Same folder as ${OUT_A}": ${sameA}; Codex "Same folder as ${OUT_B}": ${sameB}; scratch suggestion: ${sug(scratchRow)}`)
  const before = externalRuns()
  ev.push(`External runs before any click: ${before}`)
  ev.push(`Screenshot: ${await shot(page, 'plan5-15-listed')}`)

  // File the Codex one on its button.
  await outsideItem(page, codexRow!.title ?? codexRow!.firstMessage).getByRole('button', { name: `File under ${OUT_B}` }).click()
  const first = await waitFor('filed run', async () => (await runsFor(page, gB.id)).find((r) => r.nativeRef === filed.id), 60_000)
  // Filing creates the run first, then reads the thread and imports its last turn: wait for the import.
  const run = await waitFor('imported answer', async () => {
    const r = (await runsFor(page, gB.id)).find((x) => x.id === first.id)
    return r?.hasOutput && finalAnswerText(first.id) ? r : null
  }, 60_000).catch(async () => (await runsFor(page, gB.id)).find((x) => x.id === first.id)!)
  const after = externalRuns()
  const answer = finalAnswerText(run.id)
  const row = sessionRow(filed.id)
  await openTab(page, OUT_B)
  const item = await runItemText(page, run.id)
  const labeled = item.includes('Started in the Codex app')
  ev.push(`Filed: run ${run.id} status=${run.status} hasOutput=${run.hasOutput}; external runs ${before} -> ${after}; session row ${JSON.stringify(row)}; events: ${eventTypes(run.id)}`)
  ev.push(`Answer shown: ${JSON.stringify(answer)}; run log text: ${JSON.stringify(item)}`)
  ev.push(`Labeled "Started in the Codex app": ${labeled}`)
  await page.locator(`[id="run-${run.id}"]`).scrollIntoViewIfNeeded()
  ev.push(`Screenshot: ${await shot(page, 'plan5-15-filed')}`)
  const stillNew = (await outsideRows(page)).filter((r) => r.id === claudeRow?.id || r.id === scratchRow?.id).length === 2
  ev.push(`Unclicked sessions still new: ${stillNew}`)
  await quit(l)
  const ok =
    !!claudeRow && !!codexRow && !!scratchRow && sameA && sameB && !scratchRow.suggestion && before === 0 && after === 1 &&
    row?.state === 'filed' && row.runId === run.id && run.status === 'idle' && run.hasOutput && !!answer?.includes(OUT_CODEX_WORD) && labeled && stillNew
  record('15', ok ? 'PASS' : 'FAIL', ev)
}

async function step16(): Promise<void> {
  const ev: string[] = []
  const st = outState()
  if (!st.claude || !st.filed || !st.scratch) throw new Error('Step 16 needs step 15 first (same ORBIT_ACCEPT_HOME)')
  const l = await launch(outsideEnv())
  const { page } = l
  await openTab(page, 'Home')
  await waitFor('outside rows', async () => ((await outsideRows(page)).length >= 2 ? true : null), 60_000)
  assertOnlyOurSessions(st)
  const gB = await goal(page, OUT_B)

  // Dismiss the Claude one; touch its transcript so the next scan lists it again; it stays hidden.
  await outsideItem(page, OUT_CLAUDE_LINE).getByRole('button', { name: 'Dismiss' }).click()
  await waitFor('dismissed', async () => (sessionRow(st.claude!)?.state === 'dismissed' ? true : null), 15_000)
  const transcript = join(OUT_CLAUDE_PROJECTS, outHome(OUT_A).replace(/[^a-zA-Z0-9]/g, '-'), `${st.claude}.jsonl`)
  const now = new Date()
  utimesSync(transcript, now, now)
  await page.evaluate(() => window.orbit.outside.scan())
  const afterScan = await outsideRows(page)
  const hidden = !afterScan.some((r) => r.provider === 'claude') && sessionRow(st.claude)?.state === 'dismissed'
  ev.push(`Dismissed the Claude session, touched its transcript, rescanned: rows ${JSON.stringify(afterScan.map((r) => r.firstMessage))}; stored state ${sessionRow(st.claude)?.state}; stays hidden: ${hidden}`)

  // Archive the scratch thread while it is still new: the next scan removes it (thread/list archived:true with ids).
  const scratchBefore = sessionRow(st.scratch)
  const rpc = new CodexRpc('acceptance')
  try {
    await rpc.init()
    await rpc.request('thread/archive', { threadId: st.scratch })
    archived(`[accept] archived codex thread ${st.scratch} (outside, step 16 sweep check)`)
  } finally {
    rpc.close()
  }
  await page.evaluate(() => window.orbit.outside.scan())
  const scratchAfter = sessionRow(st.scratch)
  const swept = scratchBefore?.state === 'new' && scratchAfter === undefined && !(await outsideRows(page)).some((r) => r.firstMessage === OUT_SCRATCH_PROMPT)
  ev.push(`Scratch thread ${st.scratch} stored ${JSON.stringify(scratchBefore)} before archiving, ${JSON.stringify(scratchAfter ?? null)} after the next scan; removed: ${swept}`)
  await sleep(500)
  ev.push(`Screenshot: ${await shot(page, 'plan5-16-dismissed-swept')}`)

  // Continue the filed Codex session from Orbit once it has been quiet 2 minutes (real time).
  await openTab(page, OUT_B)
  const run = (await runsFor(page, gB.id)).find((r) => r.nativeRef === st.filed)!
  const turnsBefore = await providerTurns('codex', st.filed)
  const blockShown = await page.getByText(/Active in the last 2 minutes/).isVisible().catch(() => false)
  ev.push(`Filed run ${run.id}; provider turns before: ${turnsSummary(turnsBefore)}; composer says "Active in the last 2 minutes" at open: ${blockShown}`)
  const continueBtn = page.getByRole('button', { name: 'Continue with Codex' })
  // The message is typed first (Continue also needs text); the button turns on only once the session is quiet.
  await page.getByLabel('Message').fill(`Reply with one short sentence that ends with the word ${OUT_CONTINUE_WORD}. Do not run any commands.`)
  const enabledWhileBlocked = await continueBtn.isEnabled()
  const waitedFrom = Date.now()
  await waitFor('continue enabled after the quiet period', async () => ((await continueBtn.isVisible()) && (await continueBtn.isEnabled()) ? true : null), 300_000)
  const outside = (await runsFor(page, gB.id)).find((r) => r.id === run.id) as Run & { outside?: { recordActivityAt: string | null } }
  ev.push(`With the message typed, Continue enabled while blocked: ${enabledWhileBlocked}; enabled after ${Math.round((Date.now() - waitedFrom) / 1000)}s of waiting; record activity ${outside.outside?.recordActivityAt}, now ${new Date().toISOString()}`)
  // Continue keeps the run's model; an outside session's is unknown, so Orbit uses the provider default (shown).
  const picker = await page.getByRole('button', { name: /^Model:/ }).getAttribute('aria-label')
  ev.push(`Composer model (locked on continue): ${JSON.stringify(picker)}`)
  await continueBtn.dblclick()
  const settled = await waitFor('continued turn', async () => {
    const r = (await runsFor(page, gB.id)).find((x) => x.id === run.id)
    return r && r.status === 'idle' && (finalAnswerText(run.id) ?? '').includes(OUT_CONTINUE_WORD) ? r : null
  }, 300_000)
  const turnsAfter = await providerTurns('codex', st.filed)
  const added = (turnsAfter?.length ?? 0) - (turnsBefore?.length ?? 0)
  const carrying = (turnsAfter ?? []).filter((t) => (t.userText ?? '').includes(OUT_CONTINUE_WORD)).length
  const runsInB = (await runsFor(page, gB.id)).length
  const driven = eventsOf(run.id).filter((e) => e.type === 'external.driven').map((e) => e.payload)
  ev.push(`external.driven events: ${JSON.stringify(driven)}; run model now ${settled.model}`)
  ev.push(`Continued (double-clicked): run ${settled.status}; provider turns ${turnsBefore?.length} -> ${turnsAfter?.length} (${turnsSummary(turnsAfter)}); turns carrying the message: ${carrying}; runs in ${OUT_B}: ${runsInB}; answer ${JSON.stringify(finalAnswerText(run.id))}`)
  await page.locator(`[id="run-${run.id}"]`).scrollIntoViewIfNeeded()
  ev.push(`Screenshot: ${await shot(page, 'plan5-16-continued')}`)
  await quit(l)
  record('16', hidden && swept && (!blockShown || !enabledWhileBlocked) && added === 1 && carrying === 1 && runsInB === 1 ? 'PASS' : 'FAIL', ev)
}

// ---------- detached runs plan: step 17 ----------

type Detached = 'claude' | 'codex'
const DETACHED_GOAL: Record<Detached, string> = { claude: 'Detached Claude', codex: 'Detached Codex' }
const DETACHED_MODEL: Record<Detached, string> = { claude: 'Haiku 5.5', codex: 'GPT-6.1 Terra' }
/** A process step 17 saw the app start, checked at the end and stopped by this pid only if it is still running. */
interface TrackedPid {
  pid: number
  what: string
  /**
   * What its command line must show (a pattern), or be exactly (a string), so a pid the system gave to another process
   * is never touched.
   */
  cmd: RegExp | string
}
const tracked: TrackedPid[] = []
function track(pid: number | null | undefined, what: string, cmd: RegExp | string): number | null {
  if (!pid) return null
  if (!tracked.some((t) => t.pid === pid)) tracked.push({ pid, what, cmd })
  return pid
}
const isTracked = (t: TrackedPid): boolean => alive(t.pid) && (typeof t.cmd === 'string' ? args(t.pid) === t.cmd : t.cmd.test(args(t.pid)))

/** The run's newest keeper generation (each child of a run has a keeper of its own), or null when it has none. */
const newestGen = async (runId: string): Promise<string | null> => (await keeperGens(runId)).at(-1) ?? null
const keeperMeta = async (runId: string) => {
  const gen = await newestGen(runId)
  return gen ? readKeeperMeta(runId, gen) : null
}
const keeperLog = async (runId: string): Promise<string> => {
  const gen = await newestGen(runId)
  const log = gen ? join(keeperDir(runId, gen), KEEPER_FILES.log) : null
  return log && existsSync(log) ? readFileSync(log, 'utf8') : ''
}
const codexServerPid = () => readCodexServerRecord()?.pid ?? null
const codexWatcherLog = () => (existsSync(codexWatcherLogPath()) ? readFileSync(codexWatcherLogPath(), 'utf8') : '')
/** A claude keeper: Orbit's own binary (here Electron on the repo) in keeper mode (keeper/mode.ts). */
const KEEPER_CMD = / --orbit-keeper claude /
const CLAUDE_CMD = /claude/
const CODEX_SERVER_CMD = /codex.* app-server .*--listen unix:/

/** The recorded codex watcher, tracked by the exact command line it was started with. */
function trackWatcher(): number | null {
  const watcher = readCodexWatcherRecord()
  return watcher ? track(watcher.pid, 'codex watcher', watcher.command) : null
}

/** Records the processes the run's turn lives in now: the keeper and its claude child, or Orbit's codex app-server. */
async function trackTurn(p: Detached, runId: string): Promise<{ pid: number; what: string }[]> {
  if (p === 'claude') {
    const meta = await keeperMeta(runId)
    const keeper = track(meta?.keeperPid, `claude keeper of ${runId}`, KEEPER_CMD)
    const child = track(meta?.childPid, `claude child of ${runId}`, CLAUDE_CMD)
    return [
      ...(keeper ? [{ pid: keeper, what: 'keeper' }] : []),
      ...(child ? [{ pid: child, what: 'claude child' }] : []),
    ]
  }
  const server = track(codexServerPid(), 'codex app-server', CODEX_SERVER_CMD)
  return server ? [{ pid: server, what: 'codex app-server' }] : []
}

/**
 * Simulates losing what a run's turn lives in (a machine restart, a keeper killed): SIGKILLs the run's keeper and its
 * claude child, or Orbit's codex app-server and the watcher, each by its recorded pid and only while its command line
 * still matches, so the launch that follows has nothing to take back and settles the run from the provider's record.
 */
async function loseTurnProcesses(runId: string): Promise<{ pid: number; what: string }[]> {
  const lost = await trackTurn(SOURCE, runId)
  const watcher = SOURCE === 'codex' ? trackWatcher() : null
  if (watcher) lost.push({ pid: watcher, what: 'codex watcher' })
  for (const { pid } of lost) {
    const t = tracked.find((x) => x.pid === pid)
    if (!t || !isTracked(t)) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
  return lost
}

const pidsLine = (pids: { pid: number; what: string }[]) =>
  pids.map((x) => `${x.what} ${x.pid} ${alive(x.pid) ? 'alive' : 'gone'} (${args(x.pid).slice(0, 90) || 'no process'})`).join('; ')

async function ensureGoal(page: Page, title: string): Promise<Goal> {
  if (!(await goals(page)).some((g) => g.title === title)) await createGoal(page, title)
  await openTab(page, title)
  return goal(page, title)
}

/** Waits for the run of `goalId` started after `before` was read. */
const newRunOf = (page: Page, goalId: string, before: Set<string>) =>
  waitFor('new run', async () => (await runsFor(page, goalId)).find((r) => !before.has(r.id)))

const openRequests = async (page: Page, goalId: string, runId: string) =>
  ((await page.evaluate((id) => window.orbit.pending.list(id), goalId)) as { id: string; runId: string; state: string }[]).filter(
    (p) => p.runId === runId && p.state === 'open',
  )

/** After relaunch: the run's outcome as Chad sees it, and whether it matches a turn that simply finished. */
async function reattachedOutcome(page: Page, goalId: string, runId: string, tag: string, file: string, label: string, ev: string[]): Promise<boolean> {
  // Claude may move the command to a background job (a hook blocks a foreground `sleep` chain): its first turn then
  // ends idle with the job running, and the tagged answer comes in a follow-up turn once the job finishes.
  await waitFor(
    'the tagged final answer',
    async () => {
      const r = (await runsFor(page, goalId)).find((x) => x.id === runId)
      return r && r.status !== 'starting' && r.status !== 'running' && finalAnswerText(runId)?.includes(tag) ? true : null
    },
    180_000,
  ).catch(() => null)
  const settled = await waitRunSettled(page, goalId, runId, 30_000)
  const answer = finalAnswerText(runId)
  const text = await runItemText(page, runId)
  const recovered = eventsOf(runId).some((e) => (JSON.parse(e.payload) as { recovered?: boolean }).recovered === true)
  const content = existsSync(file) ? readFileSync(file, 'utf8').trim() : '(missing)'
  ev.push(`${label} After relaunch: status=${settled.status} error=${JSON.stringify(settled.error)}; final answer ${JSON.stringify(answer)}; ${file.split('/').pop()}=${JSON.stringify(content)}`)
  ev.push(`${label} Run log text: ${JSON.stringify(text)}`)
  ev.push(`${label} Events: ${eventTypes(runId)}; a recovered message stored: ${recovered}`)
  await page.locator(`[id="run-${runId}"]`).scrollIntoViewIfNeeded().catch(() => {})
  const ok =
    settled.status === 'idle' && !!answer?.includes(tag) && text.includes(tag) && !/Interrupted/i.test(text) && !/Recovered/i.test(text) && !recovered
  ev.push(`${label} Idle with the tagged answer, no "Interrupted" or "Recovered": ${ok}`)
  return ok
}

const longTurn = (file: string, tag: string) =>
  `Run this exact shell command: sleep 30 && echo done > ${file}\nAfter it finishes, reply with one short sentence that ends with the word ${tag}. Do nothing else.`

/** A. A turn running a 30 s command survives a quit: the CLI finishes it while Orbit is closed, and the relaunch shows it. */
async function survivesQuit(p: Detached, ev: string[]): Promise<boolean> {
  const label = `A-${p}.`
  const tag = `DETACHED-QUIT-${p.toUpperCase()}`
  let l = await launch()
  const g = await ensureGoal(l.page, DETACHED_GOAL[p])
  const file = join(g.homeFolder, `quit-${p}.txt`)
  const before = new Set((await runsFor(l.page, g.id)).map((r) => r.id))
  await startOn(l.page, p, DETACHED_MODEL[p], longTurn(`quit-${p}.txt`, tag))
  const run = await newRunOf(l.page, g.id, before)
  await waitFor('tool started', async () => eventsOf(run.id).some((e) => e.type === 'tool.started'), 180_000)
  const turn = await trackTurn(p, run.id)
  ev.push(`${label} Started ${DETACHED_MODEL[p]} run ${run.id}; tool started (events: ${eventTypes(run.id)}); processes: ${pidsLine(turn)}`)
  const dialogs = await closeApp(l.app)
  ev.push(`${label} Quit through app.close: quit dialog calls ${dialogs}; stored run then ${JSON.stringify(runRow(run.id))}`)
  const watcher = p === 'codex' ? trackWatcher() : null
  const afterQuit = [...turn, ...(watcher ? [{ pid: watcher, what: 'codex watcher' }] : [])]
  ev.push(`${label} Right after the quit: ${pidsLine(afterQuit)}`)
  const survived = turn.length === (p === 'claude' ? 2 : 1) && turn.every((x) => alive(x.pid)) && (p === 'claude' || watcher !== null)
  const wrote = await waitFor('file written while closed', async () => existsSync(file) || null, 60_000).then(() => true, () => false)
  ev.push(`${label} ${file.split('/').pop()} appeared within 60 s while Orbit was closed: ${wrote}`)
  // Once the turn ends nothing is left to keep: the keeper ends its idle child and exits, the watcher stops the server and exits.
  const wound = await waitFor('detached processes to wind down', async () => !afterQuit.some((x) => alive(x.pid)) || null, 120_000).then(() => true, () => false)
  ev.push(`${label} After the turn ended while closed, its processes wound down by themselves: ${wound} (${pidsLine(afterQuit)})`)
  if (p === 'codex') ev.push(`${label} Watcher log: ${JSON.stringify(codexWatcherLog().trim().split('\n').slice(-4))}`)
  else ev.push(`${label} Keeper log: ${JSON.stringify((await keeperLog(run.id)).trim().split('\n').slice(-3))}`)

  l = await launch()
  await openTab(l.page, DETACHED_GOAL[p])
  const shown = await reattachedOutcome(l.page, g.id, run.id, tag, file, label, ev)
  ev.push(`${label} Screenshot: ${await shot(l.page, `detached-17-${p}-quit-relaunched`)}`)
  const relaunched = await trackTurn(p, run.id)
  const dialogs2 = await closeApp(l.app)
  ev.push(`${label} Quit again: quit dialog calls ${dialogs2}; processes then ${pidsLine(relaunched)}`)
  const ok = dialogs === 0 && dialogs2 === 0 && survived && wrote && wound && shown
  ev.push(`${label} ${ok ? 'PASS' : 'FAIL'}`)
  return ok
}

/** B. A turn waiting on an approval at quit: a notification is logged, the relaunch shows one card, and answering it ends the turn. */
async function approvalWhileClosed(p: Detached, ev: string[]): Promise<boolean> {
  const label = `B-${p}.`
  const tag = `DETACHED-APPROVED-${p.toUpperCase()}`
  const env = { ORBIT_FORCE_PROMPTS: '1' }
  // The watcher log is appended across cases: only what this case appends is read.
  const watcherLogFrom = codexWatcherLog().length
  let l = await launch(env)
  const g = await ensureGoal(l.page, DETACHED_GOAL[p])
  const name = `approved-${p}.txt`
  const file = join(g.homeFolder, name)
  const before = new Set((await runsFor(l.page, g.id)).map((r) => r.id))
  await startOn(l.page, p, DETACHED_MODEL[p], `Run this exact shell command: echo approved > ${name}\nThen reply with one short sentence that ends with the word ${tag}. Do nothing else.`)
  const run = await newRunOf(l.page, g.id, before)
  const asked = await waitFor('approval', async () => ((await openRequests(l.page, g.id, run.id)).length ? true : null), 180_000).then(() => true, () => false)
  const turn = await trackTurn(p, run.id)
  ev.push(`${label} Started with ORBIT_FORCE_PROMPTS=1: run ${run.id}; approval open: ${asked}; processes: ${pidsLine(turn)}`)
  ev.push(`${label} Screenshot before the quit: ${await shot(l.page, `detached-17-${p}-approval-open`)}`)
  const dialogs = await closeApp(l.app)
  const watcher = p === 'codex' ? trackWatcher() : null
  const afterQuit = [...turn, ...(watcher ? [{ pid: watcher, what: 'codex watcher' }] : [])]
  ev.push(`${label} Quit with the approval pending: quit dialog calls ${dialogs}; ${pidsLine(afterQuit)}`)
  const logText = async () => (p === 'claude' ? keeperLog(run.id) : codexWatcherLog().slice(watcherLogFrom))
  // Each log names the run or thread by id, never by title: the keeper's `notifying: run <id> needs you (request <id>)`,
  // the watcher's `notifying for thread <id> (<method>)` for this run's thread (with none stored, nothing matches).
  const thread = (runRow(run.id).nativeRef ?? '(no thread stored)').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const notifyLine = p === 'claude' ? new RegExp(`notifying: run ${run.id} needs you \\(request `) : new RegExp(`notifying for thread ${thread} \\(`)
  const notified = await waitFor('notification logged', async () => notifyLine.test(await logText()) || null, 30_000).then(() => true, () => false)
  const notifyLines = (await logText()).split('\n').filter((x) => notifyLine.test(x))
  ev.push(`${label} Notification logged in ${p === 'claude' ? `keepers/${run.id}/keeper.log` : 'codex-watcher.log'}: ${notified} ${JSON.stringify(notifyLines)}`)
  await sleep(3000)
  const waiting = afterQuit.every((x) => alive(x.pid)) && !existsSync(file)
  ev.push(`${label} 3 s later, still waiting (processes alive, nothing auto-answered, ${name} absent): ${waiting}`)

  l = await launch(env)
  await openTab(l.page, DETACHED_GOAL[p])
  await waitFor('approval reopened', async () => ((await openRequests(l.page, g.id, run.id)).length ? true : null), 60_000).catch(() => null)
  // Long enough for a replayed request to land twice if it were going to.
  await sleep(4000)
  const open = await openRequests(l.page, g.id, run.id)
  const cards = await l.page.getByRole('group', { name: 'Needs you' }).count()
  ev.push(`${label} After relaunch: open requests for the run ${open.length} ${JSON.stringify(open.map((x) => x.id))}; Needs you cards on screen ${cards}`)
  ev.push(`${label} Screenshot with the card: ${await shot(l.page, `detached-17-${p}-approval-relaunched`)}`)
  if (open[0]) await l.page.evaluate((id) => window.orbit.pending.answer(id, { kind: 'approval', decision: 'accept' }), open[0].id)
  // Codex under a forced approval policy may ask again for a follow-up command; those are allowed and counted.
  let more = 0
  await waitFor(
    'approved turn to end',
    async () => {
      for (const x of await openRequests(l.page, g.id, run.id)) {
        more++
        await l.page.evaluate((id) => window.orbit.pending.answer(id, { kind: 'approval', decision: 'accept' }), x.id)
      }
      const r = (await runsFor(l.page, g.id)).find((x) => x.id === run.id)
      return r && r.status !== 'starting' && r.status !== 'running' ? r : null
    },
    180_000,
  ).catch(() => null)
  ev.push(`${label} Answered the card (accept) through window.orbit.pending.answer; later approvals allowed: ${more}`)
  const shown = await reattachedOutcome(l.page, g.id, run.id, tag, file, label, ev)
  ev.push(`${label} Screenshot after: ${await shot(l.page, `detached-17-${p}-approval-done`)}`)
  const relaunched = await trackTurn(p, run.id)
  const dialogs2 = await closeApp(l.app)
  ev.push(`${label} Quit again: quit dialog calls ${dialogs2}; processes then ${pidsLine(relaunched)}`)
  const ok = asked && dialogs === 0 && dialogs2 === 0 && notified && notifyLines.length === 1 && waiting && open.length === 1 && shown
  ev.push(`${label} ${ok ? 'PASS' : 'FAIL'}`)
  return ok
}

/** C. SIGKILL to Electron mid-turn: the turn runs on under its keeper and the relaunch takes it back while it still runs. */
async function survivesCrash(ev: string[]): Promise<boolean> {
  const p: Detached = 'claude'
  const label = 'C-claude.'
  const tag = 'DETACHED-CRASH-CLAUDE'
  let l = await launch()
  const g = await ensureGoal(l.page, DETACHED_GOAL[p])
  const file = join(g.homeFolder, 'crash-claude.txt')
  const before = new Set((await runsFor(l.page, g.id)).map((r) => r.id))
  await startOn(l.page, p, DETACHED_MODEL[p], longTurn('crash-claude.txt', tag))
  const run = await newRunOf(l.page, g.id, before)
  await waitFor('tool started', async () => eventsOf(run.id).some((e) => e.type === 'tool.started'), 180_000)
  const turn = await trackTurn(p, run.id)
  // The keeper's subtree (claude, its tools and MCP servers) is meant to run on; the rest of the app's tree is not.
  const kept = new Set(turn.flatMap((t) => [t.pid, ...descendants(t.pid)]))
  const cmds = new Map(descendants(l.pid).map((x) => [x, args(x)]))
  const kids = crash(l)
  ev.push(`${label} SIGKILL to Electron main ${l.pid} mid-turn (events: ${eventTypes(run.id)}); its descendants then: ${kids.map((x) => `${x} ${args(x).slice(0, 60)}`).join('; ')}`)
  for (const x of kids) {
    const cmd = cmds.get(x)
    if (!kept.has(x) && cmd) track(x, `descendant of crashed Electron ${l.pid}`, new RegExp(`^${cmd.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  }
  await sleep(3000)
  const survived = turn.length === 2 && turn.every((x) => alive(x.pid)) && !existsSync(file)
  ev.push(`${label} 3 s after the kill, the turn still runs (keeper and claude alive, file not yet written): ${survived} (${pidsLine(turn)})`)
  ev.push(`${label} Stored run after the crash: ${JSON.stringify(runRow(run.id))}`)

  l = await launch()
  await openTab(l.page, DETACHED_GOAL[p])
  // Taken back while the work still runs: the keeper and claude alive and the file not yet written. The run reads
  // running, or idle when the turn ended by moving the command to a background job (the tagged answer follows).
  const statusAfter = (await runsFor(l.page, g.id)).find((r) => r.id === run.id)?.status
  const midTurn = turn.every((x) => alive(x.pid)) && !existsSync(file) && (statusAfter === 'running' || statusAfter === 'idle')
  ev.push(`${label} Relaunched with the work still under way: ${midTurn} (run status ${statusAfter}; file written: ${existsSync(file)}; ${pidsLine(turn)})`)
  const shown = await reattachedOutcome(l.page, g.id, run.id, tag, file, label, ev)
  ev.push(`${label} Screenshot: ${await shot(l.page, 'detached-17-claude-crash-relaunched')}`)
  const dialogs = await closeApp(l.app)
  ev.push(`${label} Quit: quit dialog calls ${dialogs}; processes then ${pidsLine(turn)}`)
  const ok = survived && midTurn && shown && dialogs === 0
  ev.push(`${label} ${ok ? 'PASS' : 'FAIL'}`)
  return ok
}

async function step17(): Promise<void> {
  const ev: string[] = []
  const cases: [string, () => Promise<boolean>][] = [
    ['A-claude', () => survivesQuit('claude', ev)],
    ['A-codex', () => survivesQuit('codex', ev)],
    ['B-claude', () => approvalWhileClosed('claude', ev)],
    ['B-codex', () => approvalWhileClosed('codex', ev)],
    ['C-claude', () => survivesCrash(ev)],
  ]
  const outcomes: string[] = []
  for (const [name, run] of cases) {
    let ok = false
    try {
      ok = await run()
    } catch (err) {
      ev.push(`${name}. Threw: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
    }
    for (const app of openApps) {
      openApps.delete(app)
      await closeApp(app).catch(() => {})
    }
    outcomes.push(`${name} ${ok ? 'PASS' : 'FAIL'}`)
  }
  // Nothing outlives its purpose: every process the step saw is gone once the last quit let it go.
  // Bounded past the keeper's own background-jobs recheck (JOBS_CHECK_MS, 60 s).
  await waitFor('tracked processes to exit', async () => !tracked.some(isTracked) || null, 75_000).catch(() => null)
  const left = tracked.filter(isTracked)
  ev.push(`Processes checked at the end (${tracked.length}): ${tracked.map((t) => `${t.what} ${t.pid} ${isTracked(t) ? 'STILL RUNNING' : 'gone'}`).join('; ')}`)
  for (const t of left) {
    try {
      process.kill(t.pid, 'SIGTERM')
    } catch {
      /* already gone */
    }
  }
  if (left.length) ev.push(`Stopped leftovers by recorded pid: ${left.map((t) => `${t.what} ${t.pid}`).join('; ')}`)
  ev.push(`Sub-cases: ${outcomes.join('; ')}`)
  record('17', outcomes.every((o) => o.endsWith('PASS')) && left.length === 0 ? 'PASS' : 'FAIL', ev)
}

/** The archive log lines, also written to <ORBIT_HOME>/archive.log for the acceptance doc. */
const archiveLog: string[] = []
const archived = (line: string) => {
  console.log(line)
  archiveLog.push(line)
  writeFileSync(join(HOME, 'archive.log'), `${archiveLog.join('\n')}\n`)
}

/** Archives every Codex thread this acceptance home created. */
async function archiveThreads(): Promise<void> {
  if (!existsSync(join(HOME, 'orbit.db'))) return
  const fromRuns = db((d) => d.prepare("SELECT native_ref FROM runs WHERE provider = 'codex' AND native_ref IS NOT NULL").all() as { native_ref: string }[])
  // Plus the threads plan 5 made outside Orbit (the filed one is also a run's native ref).
  const ids = [...new Set([...fromRuns.map((t) => t.native_ref), ...outState().created])]
  const threads = ids.map((native_ref) => ({ native_ref }))
  if (!threads.length) return
  const rpc = new CodexRpc()
  try {
    await rpc.init()
    for (const { native_ref: threadId } of threads) {
      try {
        await rpc.request('thread/archive', { threadId })
        archived(`[accept] archived codex thread ${threadId}`)
      } catch (err) {
        archived(`[accept] archive ${threadId}: ${String(err)}`)
      }
    }
  } finally {
    rpc.close()
  }
}

// ---------- Tasks plan: the Tasks session, live on both providers ----------

/** A turn ending that clearly leaves a follow-up for Chad (a separate PR). */
const FY_FOLLOW_UP =
  'Fixed the flaky upload test and merged PR 412. Next: open a separate PR for the retry logic in the uploader; I kept it out of this change so the diff stays small.'
/** A turn ending that leaves nothing to come back to. */
const FY_DONE = 'Renamed the config loader variables for readability. All tests pass and nothing is left to do.'

/** Every JSON line a stream carries, appended to `into` as it arrives (non-JSON lines are skipped). */
function jsonTap(stream: Readable, into: Record<string, unknown>[]): void {
  createInterface({ input: stream }).on('line', (line) => {
    try {
      into.push(JSON.parse(line) as Record<string, unknown>)
    } catch {
      // not a JSON line
    }
  })
}

/** What the Tasks step saw on the wire: Claude's argv and stdout, Codex's requests (stdin) and replies (stdout). */
interface ForYouWire {
  claudeArgs: string[][]
  claudeOut: Record<string, unknown>[]
  codexSent: Record<string, unknown>[]
  codexReceived: Record<string, unknown>[]
  geminiSpawns: { args: string[]; cwd: string | undefined }[]
  geminiSent: Record<string, unknown>[]
  geminiReceived: Record<string, unknown>[]
}

/** The main-process modules the Tasks step drives, loaded when it runs. */
async function forYouModules() {
  const [foryou, ops, runner, claude, codex, gemini, agentDef, geminiHousekeeping, lockdown, db, settings] = await Promise.all([
    import('../src/shared/foryou.ts'),
    import('../src/main/foryou/ops.ts'),
    import('../src/main/foryou/runner.ts'),
    import('../src/main/providers/claude/adapter.ts'),
    import('../src/main/providers/codex/adapter.ts'),
    import('../src/main/providers/gemini/adapter.ts'),
    import('../src/main/providers/gemini/agentDef.ts'),
    import('../src/main/housekeeping/gemini.ts'),
    import('../src/main/providers/codex/lockdown.ts'),
    import('../src/main/store/db.ts'),
    import('../src/main/store/settings.ts'),
  ])
  return {
    FOR_YOU_DEFAULTS: foryou.FOR_YOU_DEFAULTS,
    FOR_YOU_MODE_KEY: foryou.FOR_YOU_MODE_KEY,
    FOR_YOU_MODEL_KEY: foryou.FOR_YOU_MODEL_KEY,
    FOR_YOU_PROVIDER_KEY: foryou.FOR_YOU_PROVIDER_KEY,
    parseReply: ops.parseReply,
    ForYouRunner: runner.ForYouRunner,
    ClaudeAdapter: claude.ClaudeAdapter,
    CodexAdapter: codex.CodexAdapter,
    GeminiAdapter: gemini.GeminiAdapter,
    TOOLLESS_AGENT: agentDef.TOOLLESS_AGENT,
    agentPath: agentDef.agentPath,
    forgetConversation: geminiHousekeeping.forgetConversation,
    DISABLED_FEATURES: lockdown.DISABLED_FEATURES,
    openDb: db.openDb,
    setSetting: settings.setSetting,
  }
}
type ForYouModules = Awaited<ReturnType<typeof forYouModules>>

/** The real CLIs, spawned as the adapters would, with their traffic copied into `wire`. */
function tappedAdapters(mod: ForYouModules, wire: ForYouWire): { claude: ClaudeAdapter; codex: CodexAdapter; gemini: GeminiAdapter } {
  // Tasks runs are tool-less, so they never inject skills: a call would be a bug, said rather than served.
  const injectSkills = async (folder: string): Promise<never> => {
    throw new Error(`the Tasks step injects no skills (asked for ${folder})`)
  }
  const claude = new mod.ClaudeAdapter({
    injectSkills,
    spawn: (bin, args, cwd) => {
      wire.claudeArgs.push(args)
      const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
      jsonTap(child.stdout, wire.claudeOut)
      return child
    },
  })
  const codex = new mod.CodexAdapter({ injectSkills, spawn: (bin, args) => tappedChild(bin, args, undefined, wire.codexSent, wire.codexReceived) })
  const gemini = new mod.GeminiAdapter({
    injectSkills,
    spawn: (bin, args, cwd) => {
      wire.geminiSpawns.push({ args, cwd })
      return tappedChild(bin, args, cwd, wire.geminiSent, wire.geminiReceived)
    },
  })
  return { claude, codex, gemini }
}

/** A JSON-RPC child with every line it is sent copied into `sent` and every line it writes into `received`. */
function tappedChild(bin: string, args: string[], cwd: string | undefined, sent: Record<string, unknown>[], received: Record<string, unknown>[]): ChildLike {
  const real = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  // The adapter writes to a pass-through that feeds the real stdin, so every request is seen as sent.
  const stdin = new PassThrough()
  stdin.pipe(real.stdin)
  real.stdin.on('error', () => {})
  jsonTap(stdin, sent)
  jsonTap(real.stdout, received)
  const child = {
    stdin,
    stdout: real.stdout,
    stderr: real.stderr,
    kill: (signal?: NodeJS.Signals) => real.kill(signal),
    on: (event: string, cb: (...a: unknown[]) => void) => {
      real.on(event, cb)
      return child
    },
  }
  return child as unknown as ChildLike
}

/**
 * One batch of the two fixture turn endings on one provider, through ForYouRunner and the real adapter, in its own
 * ORBIT_HOME under `root`. Returns whether every check passed; the evidence lines go to `ev`.
 */
async function forYouBatch(mod: ForYouModules, provider: ForYouProvider, model: string, root: string, ev: string[]): Promise<boolean> {
  const home = join(root, provider)
  process.env['ORBIT_HOME'] = home
  const d = mod.openDb(join(home, 'orbit.db'))
  mod.setSetting(d, mod.FOR_YOU_MODE_KEY, 'edits')
  mod.setSetting(d, mod.FOR_YOU_PROVIDER_KEY, provider)
  mod.setSetting(d, mod.FOR_YOU_MODEL_KEY, model)
  const fixtures = [
    { id: randomUUID(), ref: randomUUID(), title: 'Uploader fixes', text: FY_FOLLOW_UP },
    { id: randomUUID(), ref: randomUUID(), title: 'Config cleanup', text: FY_DONE },
  ]
  const queuedAt = Date.now()
  const insert = d.prepare(
    'INSERT INTO todo_inputs (id, provider, native_ref, turn_key, session_title, folder, final_text, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  fixtures.forEach((f, i) => insert.run(f.id, provider, f.ref, `fixture-${i}`, f.title, '~/code/uploader', f.text, queuedAt + i))
  const [follow, done] = fixtures as [(typeof fixtures)[0], (typeof fixtures)[0]]
  ev.push(`[${provider}] queued turn endings: first ${follow.id} (leaves a follow-up), second ${done.id} (leaves none)`)

  const wire: ForYouWire = { claudeArgs: [], claudeOut: [], codexSent: [], codexReceived: [], geminiSpawns: [], geminiSent: [], geminiReceived: [] }
  const adapters = tappedAdapters(mod, wire)
  const finals: string[] = []
  const offFinal = adapters[provider].onEvent((runId, e) => {
    if (runId.startsWith('for-you:') && e.type === 'message' && e.role === 'assistant' && e.final) finals.push(e.text)
  })
  const logs: string[] = []
  const runner = new mod.ForYouRunner(d, { adapters, agents: () => null, onChange: () => {}, log: (m) => logs.push(m) })
  runner.start()
  const checks: Record<string, boolean> = {}
  try {
    const t0 = Date.now()
    // The batch the poll would send once due, sent now: exactly one exchange, no retries.
    const applied = await runner.flushNow()
    ev.push(`[${provider}] batch on ${model}: applied=${applied} in ${Math.round((Date.now() - t0) / 1000)} s; runner log: ${JSON.stringify(logs)}`)
    const raw = finals.at(-1) ?? null
    ev.push(`[${provider}] raw reply: ${JSON.stringify(raw)}`)
    const parsed = raw === null ? null : mod.parseReply(raw)
    ev.push(`[${provider}] parsed ops: ${JSON.stringify(parsed?.ops ?? null)}; reply line: ${JSON.stringify(parsed?.reply ?? null)}`)
    const consumed = (d.prepare('SELECT COUNT(*) AS n FROM todo_inputs WHERE consumed_at IS NOT NULL').get() as { n: number }).n
    const todos = d.prepare('SELECT text, origin, source_provider, source_ref, source_turn, created_by FROM todos').all() as Record<string, string>[]
    ev.push(`[${provider}] todos after the batch: ${JSON.stringify(todos)}; turn endings consumed: ${consumed}`)
    checks['reply parses and validates'] = applied && parsed !== null && consumed === 2 && !logs.some((l) => l.includes('dropped'))
    const cites = (parsed?.ops ?? []).some((op) => (op as { op?: unknown; from?: unknown }).op === 'add' && (op as { from?: unknown }).from === follow.id)
    checks['an add cites the first input'] = cites && todos.some((t) => t['source_ref'] === follow.ref && t['created_by'] === 'for_you')

    if (provider === 'claude') {
      const args = wire.claudeArgs[0] ?? []
      const at = args.indexOf('--tools')
      ev.push(`[claude] spawns: ${wire.claudeArgs.length}; argv: ${JSON.stringify(args)}`)
      const init = wire.claudeOut.find((m) => m['type'] === 'system' && m['subtype'] === 'init')
      ev.push(`[claude] init event: model=${JSON.stringify(init?.['model'])} tools=${JSON.stringify(init?.['tools'])} mcp_servers=${JSON.stringify(init?.['mcp_servers'])}`)
      checks['started with no tools (args)'] =
        at >= 0 && args[at + 1] === '' && ['--safe-mode', '--strict-mcp-config'].every((a) => args.includes(a)) && args[args.indexOf('--permission-mode') + 1] === 'manual'
      checks['init lists no tools and no MCP servers'] =
        Array.isArray(init?.['tools']) && (init['tools'] as unknown[]).length === 0 && Array.isArray(init['mcp_servers']) && (init['mcp_servers'] as unknown[]).length === 0
      ev.push(`[claude] model calls: ${wire.claudeOut.filter((m) => m['type'] === 'result').length} turn result(s)`)
    } else if (provider === 'gemini') {
      const spawned = wire.geminiSpawns[0]
      const agentFile = spawned?.cwd ? mod.agentPath(spawned.cwd, mod.TOOLLESS_AGENT) : null
      const agent = agentFile && existsSync(agentFile) ? readFileSync(agentFile, 'utf8') : ''
      const opened = wire.geminiSent.find((m) => m['method'] === 'session/new')
      ev.push(`[gemini] spawns: ${JSON.stringify(wire.geminiSpawns)}; session/new params: ${JSON.stringify(opened?.['params'] ?? null)}`)
      checks['started as the tool-less agent, no MCP servers'] =
        wire.geminiSpawns.length === 1 &&
        JSON.stringify(spawned?.args.slice(-2)) === JSON.stringify(['--agent', mod.TOOLLESS_AGENT]) &&
        ['tools: []', 'excludeDefaultComponents: true', 'inheritMcp: false'].every((line) => agent.split('\n').includes(line)) &&
        JSON.stringify((opened?.['params'] as { mcpServers?: unknown } | undefined)?.mcpServers) === '[]'
      const updates = wire.geminiReceived.filter((m) => m['method'] === 'session/update').map((m) => ((m['params'] as { update?: { sessionUpdate?: string } }).update?.sessionUpdate ?? ''))
      const asked = wire.geminiReceived.filter((m) => m['method'] === 'session/request_permission').length
      ev.push(`[gemini] tool calls: ${updates.filter((u) => u === 'tool_call').length}; permission requests: ${asked}; model calls: ${wire.geminiSent.filter((m) => m['method'] === 'session/prompt').length} session/prompt request(s)`)
      checks['the turn called no tool'] = updates.length > 0 && !updates.includes('tool_call') && asked === 0
    } else {
      const start = wire.codexSent.find((m) => m['method'] === 'thread/start')
      const params = (start?.['params'] ?? {}) as { sandbox?: unknown; approvalPolicy?: unknown; ephemeral?: unknown; config?: Record<string, unknown> }
      ev.push(`[codex] thread/start params: ${JSON.stringify(params)}`)
      const features = (params.config?.['features'] ?? {}) as Record<string, unknown>
      const servers = Object.values((params.config?.['mcp_servers'] ?? {}) as Record<string, { enabled?: unknown }>)
      checks['started with no tools (read-only, never approve, lockdown)'] =
        params.sandbox === 'read-only' &&
        params.approvalPolicy === 'never' &&
        params.ephemeral === false &&
        params.config?.['web_search'] === 'disabled' &&
        JSON.stringify(params.config?.['notify']) === '[]' &&
        mod.DISABLED_FEATURES.every((f) => features[f] === false) &&
        servers.every((s) => s.enabled === false)
      ev.push(`[codex] model calls: ${wire.codexSent.filter((m) => m['method'] === 'turn/start').length} turn/start request(s)`)
    }
  } finally {
    // A thread/list or archive that throws still leaves the runner and adapters disposed and the database closed.
    try {
      if (provider === 'codex') {
        // Retire (and so archive) every session this batch recorded, then confirm each thread it created is archived.
        const unretired = () => (d.prepare('SELECT COUNT(*) AS n FROM for_you_session WHERE retired_at IS NULL').get() as { n: number }).n
        for (let left = unretired(); left > 0; left--) await runner.retireCurrent()
        const startIds = new Set(wire.codexSent.filter((m) => m['method'] === 'thread/start').map((m) => m['id']))
        const threads = wire.codexReceived
          .filter((m) => startIds.has(m['id']))
          .map((m) => ((m['result'] as { thread?: { id?: string } } | undefined)?.thread?.id ?? null))
          .filter((id): id is string => id !== null)
        let allArchived = threads.length > 0
        for (const threadId of threads) {
          const req = wire.codexSent.find((m) => m['method'] === 'thread/archive' && (m['params'] as { threadId?: string })?.threadId === threadId)
          const res = req ? wire.codexReceived.find((m) => m['id'] === req['id']) : undefined
          if (!req) await adapters.codex.archive(threadId)
          const listed = await adapters.codex.call<{ data: { id: string }[] }>('thread/list', { archived: true, includedThreadIds: [threadId] })
          const isArchived = listed.data.some((t) => t.id === threadId)
          archived(`[accept] archived codex thread ${threadId} (Tasks session; archive response ${JSON.stringify(res ?? 'sent by the step')}; thread/list archived:true lists it: ${isArchived})`)
          ev.push(`[codex] thread ${threadId}: thread/archive ${res && !('error' in res) ? 'answered ok' : JSON.stringify(res ?? null)}; listed as archived: ${isArchived}`)
          allArchived &&= isArchived
        }
        checks['Codex thread archived'] = allArchived && unretired() === 0
      }
    } finally {
      offFinal()
      runner.dispose()
      adapters.claude.dispose()
      adapters.codex.dispose()
      adapters.gemini.dispose()
      d.close()
      if (provider === 'gemini') {
        // agy saves every session as a conversation in Chad's agy store: the ones this batch made are deleted.
        const made = wire.geminiReceived.flatMap((m) => ((m['result'] as { sessionId?: unknown } | undefined)?.sessionId ?? [])) as string[]
        if (made.length) {
          const bin = await resolveGeminiBin()
          for (const id of made) await mod.forgetConversation(bin, id)
        }
        ev.push(`[gemini] deleted agy conversations: ${JSON.stringify(made)}`)
      }
    }
  }
  for (const [name, ok] of Object.entries(checks)) ev.push(`[${provider}] ${ok ? 'PASS' : 'FAIL'}: ${name}`)
  return Object.values(checks).every(Boolean) && Object.keys(checks).length === 4
}

/**
 * Tasks plan Task 12: one batch of two fixture turn endings on Claude Haiku, one on Codex Terra and one on Gemini
 * Hydrogen, through the Tasks runner and the real adapters, in a temp ORBIT_HOME deleted afterwards. Checks the reply
 * parses and validates, an add cites the turn ending that leaves a follow-up, the session started with no tools (and
 * on Gemini called none), and the Codex thread is archived; the Gemini conversations are deleted from agy's store.
 */
async function stepForYou(): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-foryou-')))
  const saved = { home: process.env['ORBIT_HOME'], watch: process.env['ORBIT_OUTSIDE_WATCH'] }
  process.env['ORBIT_OUTSIDE_WATCH'] = '0'
  const ev: string[] = [`ORBIT_HOME root ${root}`]
  let pass = true
  try {
    const mod = await forYouModules()
    for (const provider of ['claude', 'codex', 'gemini'] as const) {
      try {
        pass = (await forYouBatch(mod, provider, mod.FOR_YOU_DEFAULTS[provider].model, root, ev)) && pass
      } catch (err) {
        pass = false
        ev.push(`[${provider}] threw: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
      }
    }
  } finally {
    for (const [key, value] of [['ORBIT_HOME', saved.home], ['ORBIT_OUTSIDE_WATCH', saved.watch]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
    ev.push(`Removed ${root}: ${!existsSync(root)}`)
  }
  record('for-you', pass ? 'PASS' : 'FAIL', ev)
}

const STEPS: Record<string, () => Promise<void>> = {
  '1': step1, '2': step2, '3': step3, '4': step4, '5': step5, '6': step6, '7': step7, '8': step8,
  '9': step9, '10': step10, '11': step11, '12': step12, '13': step13, '14': step14, '15': step15, '16': step16,
  '17': step17, 'for-you': stepForYou,
}

async function main(): Promise<void> {
  console.log(`[accept] ORBIT_HOME=${HOME}`)
  seedPreferredAgent(HOME)
  const wanted = process.argv.slice(2).filter((a) => a in STEPS)
  const steps = wanted.length ? wanted : Object.keys(STEPS)
  try {
    for (const s of steps) {
      try {
        await STEPS[s]!()
      } catch (err) {
        record(s, 'FAIL', [`Step threw: ${err instanceof Error ? err.stack ?? err.message : String(err)}`])
      }
      for (const app of openApps) {
        openApps.delete(app)
        await closeApp(app).catch(() => {})
      }
    }
  } finally {
    if (!process.env['ORBIT_ACCEPT_KEEP_THREADS']) await archiveThreads()
  }
  console.log(`[accept] results: ${RESULTS}`)
  for (const r of results) console.log(`Step ${r.step}: ${r.status}`)
}

await main()
