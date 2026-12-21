// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { run } from './run'

it('repairs only the matching pin and restarts only after a verified change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-pin-'))
  try {
    const binary = join(dir, 'test-pin')
    const build = await run('xcrun', ['swiftc', '-swift-version', '6', '-D', 'DOCK_TEST', '-parse-as-library',
      'native/dock/OrbitDock.swift', 'tests/scripts/DockPin.swift', '-o', binary])
    expect(build.status, build.stderr).toBe(0)
    const test = await run(binary, [dir])
    expect(test.status, test.stderr).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
