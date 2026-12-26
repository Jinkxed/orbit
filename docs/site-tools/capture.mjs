// The website's media, shot from Orbit's fixture preview (serve.mjs, sample data, never anyone's own), in one color
// theme, with the sample ChatGPT dot found (`?dot=ready`) and Previous work folded, as the site shows the board. shoot.sh runs it for every scene in dark and light and for the Themes gallery; run it alone to redo a scene.
// Usage: node capture.mjs <repo> <outdir> <color-theme-id> <suffix> [scene,...]
// Stills are 1440x900 at 2x; recordings are CDP screencast frames (1440x900) with a drawn cursor, encoded by ffmpeg.
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const [wt, out, color, suffix, only] = process.argv.slice(2)
const req = createRequire(resolve(wt, 'package.json'))
const pw = await import(pathToFileURL(req.resolve('playwright')).href)
const chromium = pw.chromium ?? pw.default.chromium
const size = { width: 1440, height: 900 }
// The fixture preview's port: shoot.sh passes its own; 5199 is serve.mjs's usual one.
const origin = `http://127.0.0.1:${Number(process.env.ORBIT_SITE_PORT ?? 5199)}`
mkdirSync(out, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })

async function open({ scale = 2, query = '', dayExample = false } = {}) {
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: scale })
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  if (dayExample) await page.clock.setFixedTime(new Date('2026-12-10T10:45:00Z'))
  page.on('pageerror', (e) => console.log('pageerror', e.message))
  const params = new URLSearchParams(query.replace(/^\?/, ''))
  if (!params.has('dot')) params.set('dot', 'ready')
  await page.goto(`${origin}/?${params}`, { waitUntil: 'networkidle', timeout: 600_000 })
  if (!(await page.evaluate(() => window.orbit?.fixture === true))) {
    await context.close()
    throw new Error('Expected the in-memory Orbit fixture bridge')
  }
  // The theme goes through Orbit's own Appearance setting, so the app keeps it through every change it re-reads.
  await page.evaluate(async (color) => {
    await window.orbit.settings.set('appearance', JSON.stringify({ color }))
    await window.orbit.settings.set('composer.openStarted', 'stay')
  }, color)
  await page.waitForTimeout(900)
  // Sample-data chrome stays hidden however often the app re-renders it.
  await page.evaluate(() => {
    const hide = () => {
      for (const el of document.querySelectorAll('span')) if (el.textContent === 'Fixture data' && el.children.length === 0) (el.closest('[class*="tag" i]') ?? el).style.display = 'none'
      for (const el of document.querySelectorAll('p,div,span')) if (el.children.length === 0 && el.textContent.startsWith("Couldn't read Claude scheduled")) el.style.display = 'none'
    }
    hide()
    new MutationObserver(hide).observe(document.body, { childList: true, subtree: true })
  })
  // Folded through the board's own control, which keeps it folded for every view after.
  await page.getByRole('button', { name: 'Collapse Previous work' }).click()
  await page.waitForTimeout(500)
  return { context, page }
}

/** A cursor drawn on the page (screencasts have none), following mouse and drag events. */
async function cursor(page) {
  await page.evaluate(() => {
    const light = document.documentElement.dataset.themeKind === 'light'
    const c = document.createElement('div')
    c.style.cssText = 'position:fixed;z-index:99999;pointer-events:none;left:0;top:0;transform:translate(-4px,-2px)'
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    for (const [k, v] of [['viewBox', '0 0 24 24'], ['width', '22'], ['height', '22']]) svg.setAttribute(k, v)
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    for (const [k, v] of [['d', 'M3 2l7 19 2.5-8.5L21 10z'], ['fill', light ? '#111' : '#fff'], ['stroke', light ? '#fff' : '#000'], ['stroke-width', '1.5'], ['stroke-linejoin', 'round']]) path.setAttribute(k, v)
    svg.appendChild(path)
    c.appendChild(svg)
    document.body.appendChild(c)
    const move = (e) => { if (e.clientX || e.clientY) { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px' } }
    for (const t of ['mousemove', 'dragover', 'drag']) document.addEventListener(t, move, true)
  })
}

/**
 * Records `act` as an MP4 at `<name>-<suffix>.mp4`, with a poster of its `poster` frame: the last (what the loop
 * settles on) or the first (what plays first). Screencast frames come at the page's CSS size, so recordings are 1440 wide.
 */
async function record(name, act, { poster = 'last' } = {}) {
  const { context, page } = await open({ scale: 1 })
  await cursor(page)
  const dir = resolve(out, `frames-${name}-${suffix}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const frames = []
  let stopped = false
  const cdp = await context.newCDPSession(page)
  cdp.on('Page.screencastFrame', async (f) => {
    // A frame can arrive after the stop: it is dropped, never written into a folder already cleared.
    if (stopped) return
    const file = resolve(dir, `f${String(frames.length).padStart(5, '0')}.png`)
    writeFileSync(file, Buffer.from(f.data, 'base64'))
    frames.push({ file, t: f.metadata.timestamp })
    await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'png', maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 })
  // The first frames can be the compositor's from before the sample-data chrome was hidden: only frames swapped after
  // the page has painted twice since the screencast started are kept, by each frame's own timestamp (whatever order
  // the events arrive in).
  const settledAt = await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(Date.now() / 1000)))))
  await page.mouse.move(720, 600)
  await page.waitForTimeout(900)
  await act(page)
  await page.waitForTimeout(2200)
  stopped = true
  await cdp.send('Page.stopScreencast')
  const kept = frames.filter((f) => f.t >= settledAt)
  const list = resolve(dir, 'frames.txt')
  writeFileSync(list, kept.map((f, i) => `file '${f.file}'\nduration ${((kept[i + 1]?.t ?? f.t + 2) - f.t).toFixed(3)}`).join('\n') + `\nfile '${kept.at(-1).file}'\n`)
  const mp4 = resolve(out, `${name}-${suffix}.mp4`)
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-vf', 'fps=30,scale=1440:-2:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-crf', '22', '-movflags', '+faststart', '-an', mp4])
  // The poster straight from that frame's lossless capture, not decoded back out of the video.
  copyFileSync((poster === 'first' ? kept[0] : kept.at(-1)).file, resolve(out, `${name}-${suffix}-poster.png`))
  rmSync(dir, { recursive: true, force: true })
  console.log(name, suffix, kept.length, 'frames')
  await context.close()
}

const center = async (loc, dy = null) => { const b = await loc.boundingBox(); return { x: b.x + b.width / 2, y: dy === null ? b.y + b.height / 2 : b.y + dy } }
const card = (page, t) => page.locator('li', { hasText: t }).last()
async function drag(page, from, to, steps = 40) {
  const a = await center(from, 28), b = await center(to, 28)
  await page.mouse.move(a.x, a.y, { steps: 25 })
  await page.waitForTimeout(350)
  await page.mouse.down()
  await page.mouse.move(a.x + 10, a.y - 10, { steps: 5 })
  await page.mouse.move(b.x, b.y, { steps })
  await page.waitForTimeout(600)
  await page.mouse.up()
  await page.waitForTimeout(800)
}
async function group(page, { slow }) {
  await drag(page, card(page, 'Rebuild the tier comparison table'), card(page, 'Pull the public pricing pages'), slow ? 40 : 12)
  const name = page.getByRole('textbox', { name: 'Group name' })
  await name.selectText()
  await name.pressSequentially('Pricing launch', { delay: slow ? 90 : 0 })
  if (slow) await page.waitForTimeout(400)
  await name.press('Enter')
  const pricing = page.getByRole('listitem', { name: 'Pricing launch' })
  await pricing.waitFor()
  await drag(page, card(page, 'Docs site dark mode toggle'), pricing, slow ? 40 : 12)
  await pricing.getByText('Docs site dark mode toggle', { exact: true }).waitFor()
}
async function click(page, loc, pause = 350) { const p = await center(loc); await page.mouse.move(p.x, p.y, { steps: 22 }); await page.waitForTimeout(180); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(pause) }
async function send(page, prompt, pick) {
  await click(page, page.locator('textarea').last(), 150)
  await page.keyboard.type(prompt, { delay: 28 })
  await page.waitForTimeout(300)
  if (pick) {
    await click(page, page.getByRole('button', { name: /^Model:/ }).first(), 500)
    for (const step of pick) await click(page, page.getByRole('listbox', { name: 'Model' }).getByText(step, { exact: true }).first(), 450)
    if (await page.getByRole('listbox', { name: 'Model' }).isVisible().catch(() => false)) await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
  }
  await click(page, page.getByRole('button', { name: 'Send' }), 1400)
}
const still = async (page, name, clip) => page.screenshot({ path: resolve(out, `${name}-${suffix}.png`), ...(clip ? { clip } : {}) })
const tab = (page, name) => page.getByRole('tab', { name, exact: true }).or(page.getByRole('link', { name, exact: true })).or(page.getByText(name, { exact: true })).first().click()

// Give the browser fixture a small, consistent day using the same snapshot cache that Plan reads.
async function seedPlan(page) {
  const shared = '/@fs' + resolve(wt, 'src/shared')
  const storage = '/@fs' + resolve(wt, 'src/renderer/plan/DayStorage.ts')
  await page.evaluate(async ({ shared, storage }) => {
    const { acceptDaySnapshot } = await import(shared + '/planDay.ts')
    const { SCHEDULE_KEY } = await import(shared + '/schedule.ts')
    const { dayStorageKey } = await import(storage)
    const day = '2026-12-10'
    const at = (time) => Date.parse(day + 'T' + time + ':00Z')
    const meeting = (eventId, title, start, end, brief) => ({
      calendarId: 'studio', eventId, title, start: at(start), end: at(end), brief,
      busy: true, allDay: false, cancelled: false, private: false,
    })
    const snapshot = {
      account: { provider: 'Google Calendar', id: 'synthetic-studio', label: 'Studio calendar' },
      day, zone: 'UTC', capturedAt: at('10:40'), coverage: 'complete', unresolved: 0,
      workingHours: [{ start: '09:00', end: '17:00' }],
      calendars: [{ id: 'studio', title: 'Studio calendar', visibility: 'included' }],
      occurrences: [
        meeting('pricing', 'Pricing launch review', '09:30', '10:15', {
          purpose: 'Review the tier comparison and agree on final changes before the launch.',
          prior: 'The pricing table and draft FAQ were ready for review.',
          changes: 'The team agreed to show annual billing beside each monthly price.',
        }),
        meeting('support', 'Support handoff', '12:00', '12:30'),
        meeting('docs', 'Docs walkthrough', '14:00', '14:30'),
      ],
      evidence: [{
        calendarId: 'studio', eventId: 'pricing', source: 'Meeting notes', reference: 'Pricing launch review',
        claims: [{
          kind: 'commitment', side: 'mine', action: 'Send the updated tier comparison to Support',
          owner: 'Avery', quote: 'I’ll send Support the revised tier comparison before the handoff.',
        }],
      }],
    }
    let nextId = 0
    const account = acceptDaySnapshot(undefined, snapshot, new Set(), () => 'site-plan-' + (++nextId))
    localStorage.setItem(dayStorageKey, JSON.stringify({ accounts: [account], active: account.key, revoked: [], adHoc: [] }))
    await window.orbit.settings.set(SCHEDULE_KEY, JSON.stringify({
      days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timeZone: 'UTC',
    }))
  }, { shared, storage })
}

const scenes = {
  async board() { const { context, page } = await open(); await group(page, { slow: false }); await page.mouse.move(5, 890); await page.waitForTimeout(700); await still(page, 'board'); await context.close() },
  async plan() {
    const { context, page } = await open({ dayExample: true })
    await seedPlan(page)
    await tab(page, 'Plan')
    await page.getByRole('navigation', { name: 'Plan day schedule' }).getByRole('button', { name: /Pricing launch review/ }).click()
    const brief = page.getByRole('region', { name: 'Day brief' })
    await brief.getByRole('heading', { name: 'Pricing launch review' }).waitFor()
    await brief.getByRole('button', { name: 'Add task' }).click()
    const task = brief.getByRole('textbox', { name: 'New todo' })
    await task.fill('Add annual billing to the pricing table')
    await task.press('Enter')
    await brief.getByRole('button', { name: 'Add annual billing to the pricing table' }).waitFor()
    await task.press('Escape')
    await task.waitFor({ state: 'hidden' })
    await brief.getByText('Evidence (1)', { exact: true }).click()
    const note = brief.getByRole('textbox', { name: 'My next steps' })
    await note.fill('Bring the revised comparison and the draft FAQ to the Support handoff.')
    await note.blur()
    await brief.getByRole('button', { name: 'Draft follow-up' }).waitFor()
    await page.mouse.move(5, 890)
    await still(page, 'plan')
    await context.close()
  },
  async thread() { const { context, page } = await open(); await page.locator('li', { hasText: 'Rename the billing webhook handlers' }).last().getByText('Rename the billing webhook handlers').first().click(); await page.waitForTimeout(1500); await still(page, 'thread'); await context.close() },
  async tasks() { const { context, page } = await open({ query: '?tasks=groups' }); await tab(page, 'Tasks'); await page.waitForTimeout(1300); await still(page, 'tasks'); await context.close() },
  async agents() { const { context, page } = await open(); await tab(page, 'Agents'); await page.waitForTimeout(1300); await still(page, 'agents'); await context.close() },
  // A session with side sessions, its card's list of them open from the top bar's '+N side sessions'.
  async sessions() {
    const { context, page } = await open()
    await page.locator('li', { hasText: 'Orbit: child sessions' }).last().getByText('Orbit: child sessions').first().click()
    await page.waitForTimeout(1500)
    await page.getByText(/^\+\d+ side sessions?$/).first().hover()
    await page.waitForTimeout(900)
    await still(page, 'sessions')
    await context.close()
  },
  // An agent handoff loop: a Claude session's thread with its start_side_session and send_to_session calls opened, and
  // the Codex side session they went to listed from the top bar.
  async handoff() {
    const { context, page } = await open({ query: '?handoff=loop' })
    await page.locator('li', { hasText: 'Pricing page: proposal to site' }).last().getByText('Pricing page: proposal to site').first().click()
    await page.waitForTimeout(1500)
    for (const fold of await page.getByRole('button', { name: 'Used 1 tool' }).all()) await fold.click()
    await page.getByText(/^\+\d+ side sessions?$/).first().hover()
    await page.waitForTimeout(900)
    await still(page, 'handoff')
    await context.close()
  },
  // The dot as the first thing on the board: idle with an answer not yet read (New), so its card leads Recent, the first
  // column, as its tab leads the top strip.
  async dot() {
    const { context, page } = await open({ query: '?dot=notsent' })
    await page.mouse.move(5, 890)
    await page.waitForTimeout(700)
    await still(page, 'dot', { x: 0, y: 0, width: 1440, height: 470 })
    await context.close()
  },
  // The morning brief of last night's Night shift: what needs you first, then a failed check, then what got done.
  async 'shift-brief'() {
    const { context, page } = await open()
    await tab(page, /^Shifts/)
    await page.waitForTimeout(1200)
    await page.getByText(/· Night shift ·/).first().click()
    await page.waitForTimeout(1300)
    await still(page, 'shift-brief', { x: 0, y: 118, width: 800, height: 690 })
    await context.close()
  },
  async sites() { const { context, page } = await open(); await tab(page, 'Sites'); await page.waitForTimeout(1300); await still(page, 'sites'); await context.close() },
  async appearance() { const { context, page } = await open(); await page.getByRole('button', { name: /settings/i }).first().click(); await page.waitForTimeout(800); await page.getByText('Appearance', { exact: true }).first().click(); await page.waitForTimeout(1300); await still(page, 'appearance'); await context.close() },
  async cost() {
    const { context, page } = await open()
    const c = card(page, 'Rebuild the tier comparison table'); const b = await c.boundingBox()
    await page.mouse.move(b.x + b.width - 50, b.y + 19); await page.waitForTimeout(1500)
    await still(page, 'cost', { x: b.x - 20, y: b.y - 20, width: b.width + 200, height: 150 }); await context.close()
  },
  async 'drag-video'() { await record('drag-to-group', (page) => group(page, { slow: true })) },
  // The home page's hero: a session that needs you, answered from its thread, then a new task sent to another agent.
  async 'hero-video'() {
    await record('hero', async (page) => {
      await page.waitForTimeout(900)
      await click(page, page.locator('li', { hasText: 'Rename the billing webhook handlers' }).last().getByText('Rename the billing webhook handlers').first(), 1600)
      await click(page, page.getByRole('button', { name: /^Allow/ }).first(), 1500)
      await click(page, page.getByRole('button', { name: 'Home', exact: true }).first(), 1500)
      await send(page, 'Check the tier table against the billing code', ['GPT-6.2 Sol'])
      await page.mouse.move(1430, 890, { steps: 20 })
    }, { poster: 'first' })
  },
  // Shifts: a task typed into the add box joins tonight's Night shift, then work waiting in Queued is dragged in after it.
  async 'shifts-video'() {
    await record('shifts', async (page) => {
      await click(page, page.getByRole('tab', { name: /^Shifts/ }), 1500)
      await click(page, page.getByRole('group', { name: 'Add work' }).locator('textarea'), 150)
      await page.keyboard.type('Write the release notes for 0.2', { delay: 28 })
      await page.waitForTimeout(400)
      await page.keyboard.press('Enter')
      await page.waitForTimeout(1500)
      await page.mouse.move(720, 520, { steps: 12 })
      for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 60); await page.waitForTimeout(40) }
      await page.waitForTimeout(700)
      const from = await center(page.locator('li[aria-label="Investigate why search slows down on big ledgers"]'))
      const to = await center(page.getByRole('list', { name: 'Waiting in Night shift' }))
      await page.mouse.move(from.x, from.y, { steps: 25 })
      await page.waitForTimeout(350)
      await page.mouse.down()
      await page.mouse.move(from.x + 10, from.y - 10, { steps: 5 })
      await page.mouse.move(to.x, to.y, { steps: 40 })
      await page.waitForTimeout(600)
      await page.mouse.up()
      await page.waitForTimeout(1200)
      await page.mouse.move(1430, 890, { steps: 20 })
    })
  },
  async 'composer-video'() {
    await record('composer', async (page) => {
      await send(page, 'Draft the launch email for the new pricing tiers', null)
      await send(page, 'Check the tier table against the billing code', ['GPT-6.2 Sol'])
      await send(page, 'Summarize what changed on the competitor pricing pages', ['More', 'Gemini 4 Hydrogen'])
      await page.mouse.move(1430, 890, { steps: 20 })
    })
  },
}
// A requested scene that does not exist is refused before anything is shot: a typo never passes as a finished shoot.
const unknown = only ? only.split(',').filter((name) => !Object.hasOwn(scenes, name)) : []
if (unknown.length) {
  await browser.close()
  console.error(`capture.mjs: no scene ${unknown.join(', ')}; scenes: ${Object.keys(scenes).join(', ')}`)
  process.exit(1)
}
// Every requested scene runs; any that failed fails the run once the browser is closed, so a partial shoot never passes.
const failed = []
for (const [name, run] of Object.entries(scenes)) if (!only || only.split(',').includes(name)) await run().catch((e) => { failed.push(name); console.error('FAILED', name, e.message) })
await browser.close()
if (failed.length) { console.error(`capture.mjs: ${failed.length} scene(s) failed: ${failed.join(", ")}`); process.exit(1) }
