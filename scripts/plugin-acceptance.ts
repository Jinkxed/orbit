import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Browser, type Page } from 'playwright'
import { parsePluginTag } from '../src/shared/plugins/manifest'
import { APP_PAGE_URL } from '../src/main/appScheme'
import { recordTickets } from '../src/main/store/tickets'
import { acceptancePaths, ACCEPTANCE_ROOT_PREFIX, FIXTURE_RELEASE_URLS } from '../src/main/plugins/acceptanceMode'
import { digestOf, GitHubPlugins, MAX_ARCHIVE_BYTES, type GitHubRelease } from '../src/main/plugins/github'

const [, , binaryFlag, candidate, mode, first, second] = process.argv
if (binaryFlag !== '--binary' || !candidate ||
    !((mode === '--fixtures' && process.argv.length === 5) ||
      ((mode === '--public' || mode === '--private') && first && second && first !== second && process.argv.length === 7))) {
  throw new Error('Use --binary <Orbit executable> --fixtures or (--public | --private) <v1 URL> <v2 URL>')
}
const binary = realpathSync(candidate)
const root = mkdtempSync(join(realpathSync('/private/tmp'), ACCEPTANCE_ROOT_PREFIX))
for (const name of ['home', 'tmp', 'data', 'electron', 'claude', 'codex', 'bin', 'denied']) {
  mkdirSync(join(root, name), { mode: 0o700 })
}
writeFileSync(join(root, '.orbit-plugin-acceptance'), 'orbit\n', { mode: 0o600 })
const paths = acceptancePaths(root)
const reportPath = join(mkdtempSync('/private/tmp/orbit-plugin-receipt-'), 'report.json')
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const before = digestOf(readFileSync(binary))
const dbPath = join(paths.data, 'orbit.db')
const names = ['Synthetic conversation A', 'Synthetic conversation B']
const ids = ['59500000-0000-4000-8000-000000000001', '59500000-0000-4000-8000-000000000002']
const versions = ['1.0.0', '1.1.0']
const fixture = mode === '--fixtures'
const privateRun = mode === '--private'
const fixtureArchiveDir = process.env['ORBIT_PLUGIN_ACCEPTANCE_ARCHIVE_DIR']
if (!fixture && fixtureArchiveDir) throw new Error('A fixture archive directory is valid only in fixture mode')
const [v1, v2] = fixture ? FIXTURE_RELEASE_URLS : [first!, second!]
const checks: Record<string, 'pass' | 'fail'> = {}
const digests: string[] = []
let releases: GitHubRelease[] | undefined
const cliFault = join(root, 'gh-fault')
const offlineAttempt = join(root, 'unexpected-gh-attempt')

// Only gh uses the operator's home. Faults exist solely in this disposable PATH.
// Successful requests run the real CLI unchanged, including the binary asset downloads.
function prepareCli() {
  const gh = realpathSync(execFileSync('/usr/bin/which', ['gh'], { encoding: 'utf8' }).trim())
  const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"
  assert(process.env.HOME)
  const env = ['HOME', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME'].flatMap((key) => {
    const value = process.env[key]
    return value ? ['export ' + key + '=' + quote(value)] : []
  })
  writeFileSync(join(root, 'bin', 'gh'), `#!/bin/sh
if [ -f "${cliFault}" ]; then
  case "$(cat "${cliFault}")" in
    signed-out) exit 1 ;;
    switched) echo '{"login":"different-account","id":123456789}'; exit 0 ;;
    denied) case "$*" in */repos/*) exit 1 ;; esac ;;
    offline) touch "${offlineAttempt}"; exit 1 ;;
  esac
fi
${env.join('\n')}
exec ${quote(gh)} "$@"
`, { mode: 0o700 })
}

const marker = join(root, 'denied-marker.txt')
let browser: Browser | undefined
let child: ChildProcess | undefined
let hits = 0
const listener = createServer((_request, reply) => {
  hits++
  reply.end('synthetic marker')
})
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))

function seed() {
  writeFileSync(join(root, 'bin', 'claude'), '#!/bin/sh\nif [ "$1" = "--version" ]; then printf "2.0.0 (Claude Code)\\n"; fi\n', { mode: 0o700 })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(readFileSync('src/main/store/schema.sql', 'utf8'))
    const setting = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)')
    for (const [key, value] of Object.entries({
      'agent.preferred': 'claude', 'onboarding.done': '1', 'ui.layout': 'top',
      'ui.selected': 'board', appearance: JSON.stringify({ color: 'default' }),
    })) setting.run(key, value)
    const insert = db.prepare("INSERT INTO runs (id,instruction,title,provider,native_ref,status,started_at,ended_at,last_event_at,has_output) VALUES(?,?,?,'claude',?,'completed',?,?,?,1)")
    for (const [index, id] of ids.entries()) insert.run(id, names[index]!, names[index]!, id, Date.now() - 1000, Date.now(), Date.now())
    const at = Date.now()
    const ticket = { id:'FIX-595', title:'Synthetic existing ticket', status:'Todo', statusType:null, description:null, url:null, updatedAt:null }
    recordTickets(db, 'claude', ids[0]!, { created:[{ ticket, at, createdAt:at }], seen:[] }, at)
  } finally {
    db.close()
  }
}

async function makeFixtures() {
  execFileSync('pnpm', ['build'], { cwd: 'examples/session-shortcut', stdio: 'inherit' })
  for (const version of versions) {
    const built = readFileSync(`examples/session-shortcut/dist/${version}/orbit-plugin.zip`)
    let bytes = built
    if (fixtureArchiveDir) {
      const asset = join(fixtureArchiveDir, `v${version}`, 'orbit-plugin.zip')
      const stat = lstatSync(asset)
      if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) throw new Error(`Invalid release archive for ${version}`)
      bytes = readFileSync(asset)
      if (!bytes.equals(built)) throw new Error(`The release archive differs from the reproducible build for ${version}`)
    }
    writeFileSync(join(root, `v${version}.zip`), bytes)
    digests.push(digestOf(bytes))
  }
  assert.notEqual(digests[0], digests[1])
  writeFileSync(join(root, 'v1.2.0.zip'), 'synthetic invalid ZIP')
  writeFileSync(marker, 'synthetic local file')
  await new Promise<void>((done, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', done)
  })
  const address = listener.address()
  assert(address && typeof address !== 'string')
  const directory = join(root, 'denied')
  const manifest = JSON.parse(readFileSync('examples/session-shortcut/manifest.json', 'utf8'))
  Object.assign(manifest, { version: '1.3.0', name: 'Denied guest' })
  manifest.contributes.tabs[0].label = 'Denied guest'
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  writeFileSync(join(directory, 'view.js'), `
    (async () => {
      const denied = async (url) => {
        try { const result = await fetch(url); return !result.ok } catch { return true }
      }
      const minimal = typeof window.require === 'undefined' && typeof window.orbit === 'undefined'
        && typeof window.orbitPlugin.views.onOpen === 'function'
        && Object.keys(window.orbitPlugin).join() === 'views'
      let data = true
      window.orbitPlugin.views.onOpen((entry) => {
        data = data && Object.keys(entry).every((key) => ['kind', 'theme', 'token'].includes(key))
      })
      const blocked = await Promise.all([
        denied(${JSON.stringify('file://' + marker)}),
        denied(${JSON.stringify(`http://127.0.0.1:${address.port}/marker`)}),
        denied('orbit-plugin://unrelated-fixture/entry.js'),
      ])
      document.body.textContent = minimal && data && blocked.every(Boolean) ? 'Guest access denied' : 'Unexpected guest access'
    })().catch(() => { document.body.textContent = 'Guest check failed' })
  `)
  execFileSync('zip', ['-q', '-X', join(root, 'v1.3.0.zip'), 'manifest.json', 'view.js'], { cwd: directory })
}

async function start(): Promise<Page> {
  acceptancePaths(root)
  assert.equal(digestOf(readFileSync(binary)), before)
  child = spawn(binary, ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), PATH: join(root, 'bin') + ':/usr/bin:/bin:/usr/sbin:/sbin',
      ORBIT_PLUGIN_ACCEPTANCE_ROOT: root, ORBIT_PLUGIN_ACCEPTANCE_FIXTURES: fixture ? '1' : '0',
      ORBIT_HOME: paths.data, ORBIT_OUTSIDE_WATCH: '0', ORBIT_USAGE: '0',
      CLAUDE_CONFIG_DIR: join(root, 'claude'), CODEX_HOME: join(root, 'codex'),
    },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => { output = (output + chunk).slice(-100_000) })
  for (let attempt = 0; attempt < 100; attempt++) {
    const endpoint = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(output)?.[1]
    if (endpoint) {
      browser = await chromium.connectOverCDP(endpoint, { timeout: 10_000 })
      for (let retry = 0; retry < 100; retry++) {
        const page = browser.contexts().flatMap((context) => context.pages()).find((p) => p.url() === APP_PAGE_URL)
        if (page) {
          page.setDefaultTimeout(8_000)
          await page.getByRole('button', { name: 'Settings', exact: true }).waitFor()
          return page
        }
        await delay(100)
      }
      throw new Error('Packaged Orbit window did not load')
    }
    if (child.exitCode !== null || child.signalCode !== null) break
    await delay(100)
  }
  throw new Error('The packaged app did not expose a loopback browser automation endpoint')
}

async function stop() {
  const running = child
  child = undefined
  if (running && running.exitCode === null && running.signalCode === null) {
    const ended = new Promise<void>((done) => running.once('exit', () => done()))
    running.kill('SIGTERM')
    await Promise.race([ended, delay(3000)])
    if (running.exitCode === null && running.signalCode === null) {
      running.kill('SIGKILL')
      await ended
    }
  }
  await browser?.close().catch(() => {})
  browser = undefined
}

const settings = async (page: Page) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tab', { name: 'Plugins', exact: true }).click()
}
const tab = (page: Page, label: string) => page.getByRole('tablist', { name: 'Navigation', exact: true }).getByRole('tab', { name: label, exact: true })
const button = (page: Page, label: string) => page.getByRole('button', { name: label, exact: true })
async function review(page: Page, url: string, field = 'GitHub release URL') {
  await page.getByRole('textbox', { name: field, exact: true }).fill(url)
  await button(page, privateRun ? 'Review with GitHub CLI' : 'Review release').click()
  if (privateRun && (url === v1 || url === v2)) {
    const expected = releases![url === v1 ? 0 : 1]!
    const review = page.getByRole('region', { name: 'Release review' })
    await review.getByText('GitHub CLI account @' + expected.account!.login + ' on github.com').waitFor({ timeout: 30_000 })
    await review.getByText('Publisher ' + expected.publisher + ' · ' + expected.repository).waitFor()
    await review.getByText('Session shortcut ' + parsePluginTag(expected.tag)!.version).waitFor()
  }
}
async function guest(pattern: RegExp): Promise<Page> {
  for (let i = 0; i < 80; i++) {
    const guests = browser?.contexts().flatMap((context) => context.pages()).filter((page) => page.url().startsWith('orbit-plugin://')) ?? []
    for (const page of guests) {
      const text = await page.locator('body').textContent({ timeout: 100 }).catch(() => '')
      if (pattern.test(text ?? '')) return page
    }
    await delay(100)
  }
  throw new Error('Expected guest view was not observed')
}

async function check(name: string, work: () => Promise<unknown>) {
  try {
    await work()
    checks[name] = 'pass'
  } catch (error) {
    checks[name] = 'fail'
    console.error(`Failed check: ${name}`)
    throw error
  }
}

async function run() {
  let page = await start()
  await check('install with explicit consent', async () => {
    await settings(page)
    await page.getByText('No plugins installed.').waitFor()
    await review(page, 'https://github.com/orbit-fixture/session-shortcut')
    await page.getByText(/Enter an exact GitHub release tag URL/).waitFor()
    await review(page, v1!)
    await page.getByRole('region', { name: 'Release review' }).waitFor()
    assert.equal(await page.evaluate(async () => (await window.orbit.plugins.list()).length), 0)
    await button(page, 'Install plugin').click()
    await page.getByText(/1\.0\.0 · Enabled/).waitFor()
    await button(page, 'Back').click()
    await tab(page, 'Shortcut').click()
    await guest(/Open a shortcut from a conversation on Home/)
    assert.equal(await button(page, 'Return to conversation').count(), 0)
  })
  const dark = await (await guest(/Open a shortcut/)).evaluate(() => getComputedStyle(document.body).backgroundColor)
  const invoke = async (index: number, keyboard: boolean) => {
    await tab(page, 'Home').click()
    const source = page.getByRole('listitem').filter({ has: button(page, 'Open ' + names[index]!) })
    await source.getByRole('button', { name: 'Open shortcut', exact: true }).click()
    await guest(/Use Return to conversation in Orbit/)
    const back = button(page, 'Return to conversation')
    await back.waitFor()
    if (keyboard) await back.press('Enter')
    else await back.click()
    await page.waitForFunction(async (id) => await window.orbit.settings.get('ui.selected') === 'session:run:' + id, ids[index])
  }
  await check('click returns to the first conversation', () => invoke(0, false))
  await check('plugin update on the same executable', async () => {
    await button(page, 'Settings').click()
    await page.getByRole('radio', { name: 'Left', exact: true }).click()
    await page.getByRole('tab', { name: 'Appearance', exact: true }).click()
    await page.getByRole('radio', { name: 'Light', exact: true }).click()
    await page.getByRole('tab', { name: 'Plugins', exact: true }).click()
    if (privateRun) {
      for (const [fault, message] of [
        ['signed-out', /gh auth login/], ['switched', /account changed/], ['denied', /repository access/],
      ] as const) {
        await check('simulated ' + fault + ' at confirmation preserves 1.0.0', async () => {
          await review(page, v2!)
          writeFileSync(cliFault, fault)
          await button(page, 'Confirm update').click()
          await page.getByRole('alert').filter({ hasText: message }).waitFor()
          rmSync(cliFault)
          await page.getByText(/1\.0\.0 · Enabled/).waitFor()
          assert.equal(await page.evaluate(async () => (await window.orbit.plugins.list())[0]?.manifest.version), '1.0.0')
        })
      }
    }
    if (fixture) {
      await review(page, FIXTURE_RELEASE_URLS[2]!)
      await page.getByRole('alert').filter({ hasText: /zip|archive|central directory/i }).waitFor()
      await page.getByText(/1\.0\.0 · Enabled/).waitFor()
      checks['invalid archive preserves working installation'] = 'pass'
    }
    await button(page, 'Update').click()
    await review(page, v2!, 'GitHub release URL for Session shortcut')
    await button(page, 'Confirm update').click()
    await page.getByText(/1\.1\.0 · Enabled/).waitFor()
    assert.equal(digestOf(readFileSync(binary)), before)
    await button(page, 'Back').click()
    await tab(page, 'Shortcut').click()
    const revised = await guest(/Conversation shortcut/)
    assert.notEqual(await revised.evaluate(() => getComputedStyle(document.body).backgroundColor), dark)
    checks['rail and top navigation with distinct light and dark guest themes'] = 'pass'
  })
  await check('Enter returns to the second conversation', () => invoke(1, true))

  await check('restart recovery', async () => {
    await stop()
    writeFileSync(join(paths.data, 'plugins', 'stage-00000000-0000-0000-0000-000000000000'), 'interrupted staging')
    page = await start()
    await settings(page)
    await page.getByText(/1\.1\.0 · Enabled/).waitFor()
    assert(!readdirSync(join(paths.data, 'plugins')).some((file) => file.startsWith('stage-')))

    await stop()
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = db.prepare("SELECT state FROM plugin_installations WHERE json_extract(state, '$.active.manifest.id')='session-shortcut'").get() as { state: string }
      const digest = JSON.parse(row.state).active.digest as string
      assert.match(digest, /^[a-f0-9]{64}$/)
      writeFileSync(join(paths.data, 'plugins', `${digest}.zip`), 'synthetic interrupted activation')
    } finally {
      db.close()
    }
    page = await start()
    await settings(page)
    await page.getByText(/1\.0\.0 · Enabled/).waitFor()
    await button(page, 'Update').click()
    await review(page, v2!, 'GitHub release URL for Session shortcut')
    await button(page, 'Confirm update').click()
    await page.getByText(/1\.1\.0 · Enabled/).waitFor()
  })
  await check('rollback disable enable and removal', async () => {
    if (privateRun) writeFileSync(cliFault, 'offline')
    await button(page, 'Roll back to 1.0.0').click()
    await page.getByText(/1\.0\.0 · Enabled/).waitFor()
    await button(page, 'Disable').click()
    await page.getByText(/1\.0\.0 · Disabled/).waitFor()
    await button(page, 'Enable').click()
    await page.getByText(/1\.0\.0 · Enabled/).waitFor()
    if (privateRun) {
      await button(page, 'Back').click()
      await tab(page, 'Shortcut').click()
      await guest(/Open a shortcut from a conversation on Home/)
      await settings(page)
      assert(!existsSync(offlineAttempt))
      checks['rollback and launch without GitHub CLI'] = 'pass'
    }
    await button(page, 'Remove').click()
    if (privateRun) {
      // Removing the selected plugin returns to Home and closes Settings.
      await button(page, 'Open ' + names[0]).waitFor()
      await settings(page)
    }
    await page.getByText('No plugins installed.').waitFor()
    assert.deepEqual(readdirSync(join(paths.data, 'plugins')), [])
    await button(page, 'Back').click()
    if (!privateRun) await button(page, 'Home').click()
    for (const name of names) await button(page, 'Open ' + name).waitFor()
    await page.getByText('FIX-595', { exact: true }).first().waitFor()
    checks['native ticket and both conversations survive removal'] = 'pass'
    await tab(page, 'Shifts').click()
    await page.waitForFunction(async () => await window.orbit.settings.get('ui.selected') === 'shifts')
  })
  if (fixture) {
    await check('ungranted guest has no private bridge and cannot read foreign assets local files or network', async () => {
      await settings(page)
      await review(page, FIXTURE_RELEASE_URLS[3]!)
      await button(page, 'Install plugin').click()
      await page.getByText(/1\.3\.0 · Enabled/).waitFor()
      await button(page, 'Back').click()
      await tab(page, 'Denied guest').click()
      await guest(/^Guest access denied$/)
      assert.equal(hits, 0)
      assert.equal(await button(page, 'Return to conversation').count(), 0)
    })
  }
}

let passed = false
try {
  assert.throws(() => acceptancePaths(resolve(paths.data)), /Unsafe/)
  checks['unsafe root refusal'] = 'pass'
  seed()
  if (fixture) {
    await makeFixtures()
  } else {
    const gitHub = new GitHubPlugins()
    if (privateRun) prepareCli()
    releases = await Promise.all([v1!, v2!].map((url) => gitHub.inspect(url, AbortSignal.timeout(25_000), privateRun ? 'private' : 'public')))
    assert.notEqual(releases[0]!.digest, releases[1]!.digest)
  }
  await run()
  const required = [
    'unsafe root refusal', 'install with explicit consent', 'click returns to the first conversation',
    'plugin update on the same executable', 'Enter returns to the second conversation', 'restart recovery',
    'rollback disable enable and removal', 'rail and top navigation with distinct light and dark guest themes',
    'native ticket and both conversations survive removal',
    ...(privateRun ? ['simulated signed-out at confirmation preserves 1.0.0', 'simulated switched at confirmation preserves 1.0.0',
      'simulated denied at confirmation preserves 1.0.0', 'rollback and launch without GitHub CLI'] : []),
    ...(fixture ? ['invalid archive preserves working installation', 'ungranted guest has no private bridge and cannot read foreign assets local files or network'] : []),
  ]
  for (const name of required) assert.equal(checks[name], 'pass', `Missing required result: ${name}`)
  passed = true
} finally {
  await stop()
  listener.close()
  const after = digestOf(readFileSync(binary))
  const report = { revision, mode, passed: passed && before === after, executableBefore: before, executableAfter: after, fixtureDigests: digests, fixtureArchiveSource: fixture ? (fixtureArchiveDir ? 'external' : 'standalone build') : undefined, publicReleases: privateRun ? undefined : releases, privateReleases: privateRun ? releases : undefined, checks }
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log(reportPath, JSON.stringify(report))
  rmSync(root, { force: true, recursive: true })
  if (before !== after) throw new Error('The Orbit executable changed during acceptance')
}
