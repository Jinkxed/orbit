// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { launchProblems } from '../../scripts/launch-check.mjs'
import { executable } from '../fixtures/nodeLauncher'
import { workflowStep } from './releaseFixtures'
import { run } from './run'
import { standIns } from './standIns'

const SCRIPT = resolve(__dirname, '../../scripts/launch-check.mjs')
const WORKFLOW = readFileSync(resolve(__dirname, '../../.github/workflows/release.yml'), 'utf8')
const PASSED = ['preload=object', 'db=ok', 'ipc=ok', 'ui=ok', 'terminal=ok'].map((check) => `ORBIT_SMOKE ${check}`).join('\n')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * A stand-in app whose executable runs `body` (a /bin/sh script, written once by its text and reused, linked in as the
 * executable its Info.plist names). It writes the smoke and usage variables it was given to $LAUNCH_ENV_LOG, so a case
 * sees how it was launched.
 */
function standInApp(body: string): { app: string; env: Record<string, string>; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-launch-'))
  dirs.push(dir)
  const app = join(dir, 'Stand In.app')
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Stand In</string></dict></plist>',
  )
  symlinkSync(executable('stand-in-app', `#!/bin/sh\necho "ORBIT_SMOKE=$ORBIT_SMOKE ORBIT_USAGE=$ORBIT_USAGE" > "$LAUNCH_ENV_LOG"\n${body}\n`), join(app, 'Contents', 'MacOS', 'Stand In'))
  const log = join(dir, 'env')
  return { app, env: { ...process.env, LAUNCH_ENV_LOG: log } as Record<string, string>, log }
}

describe('a smoke launch', () => {
  it('passes when the app exits 0 by itself after every check printed ok', () => {
    expect(launchProblems(0, null, `[orbit] loading\n${PASSED}\n`)).toEqual([])
  })

  it('fails when the app is killed, exits nonzero, prints no checks, or a check fails', () => {
    expect(launchProblems(null, 'SIGKILL', '')).toEqual(['the app was killed by SIGKILL', 'the app printed none of its smoke checks'])
    expect(launchProblems(1, null, `${PASSED}\nORBIT_SMOKE storage=fail\n`)).toEqual(['the app exited 1', 'smoke check storage=fail'])
    expect(launchProblems(1, null, 'ORBIT_SMOKE preload=undefined\nORBIT_SMOKE db=ok\n')).toEqual(['the app exited 1'])
    expect(launchProblems(0, null, '[orbit] quit early\n')).toEqual(['the app printed none of its smoke checks'])
  })
})

describe('scripts/launch-check.mjs', () => {
  it("launches the app's executable in smoke mode with no usage reads, waits for it and passes its output on", async () => {
    const { app, env, log } = standInApp(`printf '%s\\n' '${PASSED.replaceAll('\n', "' '")}'; exit 0`)
    const result = await run(process.execPath, [SCRIPT, app], { env })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('ORBIT_SMOKE terminal=ok\n')
    expect(result.stdout).toContain(`${app} launched in smoke mode and passed every check`)
    expect(readFileSync(log, 'utf8')).toBe('ORBIT_SMOKE=1 ORBIT_USAGE=0\n')
  })

  it('fails, naming what went wrong, when the app is killed at launch', async () => {
    const { app, env } = standInApp('kill -9 $$')
    const result = await run(process.execPath, [SCRIPT, app], { env })
    expect(result.status).toBe(1)
    expect(result.stderr).toBe(
      `::error::launching ${app}: the app was killed by SIGKILL\n::error::launching ${app}: the app printed none of its smoke checks\n`,
    )
  })

  it('fails when a check fails', async () => {
    const { app, env } = standInApp("echo 'ORBIT_SMOKE preload=object'; echo 'ORBIT_SMOKE terminal=fail' >&2; exit 1")
    const result = await run(process.execPath, [SCRIPT, app], { env })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('ORBIT_SMOKE terminal=fail\n')
    expect(result.stderr).toContain(`::error::launching ${app}: smoke check terminal=fail\n`)
  })

  it('needs exactly one app', async () => {
    const result = await run(process.execPath, [SCRIPT])
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('usage: node scripts/launch-check.mjs <app>\n')
  })
})

describe('the release workflow', () => {
  const STEP = 'Launch the app once before anything is published'

  it('launches the app the updater ZIP holds after checking it and before anything is published', () => {
    const at = (text: string) => WORKFLOW.indexOf(`- name: ${text}\n`)
    expect(at('Check the updater ZIP, the signatures and notarization before anything is published')).toBeGreaterThan(-1)
    expect(at('Check the updater ZIP, the signatures and notarization before anything is published')).toBeLessThan(at(STEP))
    expect(at(STEP)).toBeLessThan(at('Publish'))
  })

  /** Runs the step in a folder with (or without) scripts/launch-check.mjs, with a stand-in node. */
  const runStep = async (withScript: boolean, dryRun: boolean) => {
    const cli = standIns('orbit-launch-step-')
    try {
      cli.tool('node', 'exit 0')
      if (withScript) {
        mkdirSync(join(cli.root, 'scripts'))
        writeFileSync(join(cli.root, 'scripts', 'launch-check.mjs'), '')
      }
      const result = await cli.bash(workflowStep(WORKFLOW, STEP), { DRY_RUN: String(dryRun), RUNNER_TEMP: '/runner/temp' })
      return { ...result, calls: cli.calls() }
    } finally {
      cli.remove()
    }
  }

  it('launches the extracted app in a release and in a dry run alike', async () => {
    for (const dryRun of [false, true]) {
      const result = await runStep(true, dryRun)
      expect(result.status).toBe(0)
      expect(result.calls).toEqual(['node scripts/launch-check.mjs /runner/temp/update/Orbit.app'])
    }
  })

  it('launches nothing, and says so, in a dry run of a ref from before the check', async () => {
    const result = await runStep(false, true)
    expect(result.status).toBe(0)
    expect(result.calls).toEqual([])
    expect(result.stdout).toContain('::notice::this ref has no scripts/launch-check.mjs, so its app is not launched\n')
  })
})
