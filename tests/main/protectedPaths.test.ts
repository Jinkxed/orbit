// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { autoAllowsEdit } from '../../src/main/providers/gemini/autoAllow'
import { inDataRoot } from '../../src/main/protectedPaths'

let root: string
let data: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-protected-')))
  data = join(root, 'Library', 'Orbit', 'Data')
  mkdirSync(data, { recursive: true })
  process.env['ORBIT_HOME'] = data
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** agy's write_file request for `path`, as autoAllowsEdit reads it. */
const write = (path: string) => ({ name: 'write_file', rawInput: { Path: path, Content: 'notes' } })

describe("Orbit's data root is a protected location", () => {
  it('covers the root and everything in it but the folders sessions work in, each below its own root', () => {
    for (const path of [data, join(data, 'orbit.db'), join(data, 'hooks', 'orbit-approval.pl'), join(data, 'scratch'), join(data, 'shifts', 'work'), join(data, 'shifts', 'evidence', 'item.log')]) {
      expect(inDataRoot(path), path).toBe(true)
    }
    for (const path of [join(data, 'scratch', 'quiet-otter', 'output', 'report.md'), join(data, 'shifts', 'work', 'item-1', 'src', 'app.ts'), root, join(root, 'Library', 'Orbit', 'Data-old', 'notes.md')]) {
      expect(inDataRoot(path), path).toBe(false)
    }
  })

  it('never auto-allows an edit there, while one inside a Scratch folder goes through as in any run folder', async () => {
    const scratch = join(data, 'scratch', 'quiet-otter')
    mkdirSync(scratch, { recursive: true })
    // A run whose folder holds the data root: an edit elsewhere in it is allowed, one in the data root asks.
    await expect(autoAllowsEdit([root], write(join(root, 'notes.md')))).resolves.toBe(true)
    await expect(autoAllowsEdit([root], write(join(data, 'settings.json')))).resolves.toBe(false)
    await expect(autoAllowsEdit([root], write(join(data, 'hooks', 'orbit-approval.pl')))).resolves.toBe(false)
    // A Scratch session works in its own folder.
    await expect(autoAllowsEdit([scratch], write(join(scratch, 'output', 'report.md')))).resolves.toBe(true)
  })
})
