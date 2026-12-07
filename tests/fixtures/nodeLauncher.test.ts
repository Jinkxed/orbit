import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { interpreter, nodeLauncher } from './nodeLauncher'

const ROOT = realpathSync(join(__dirname, '..', '..'))
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('nodeLauncher', () => {
  it('starts the node running the tests through a #! path with no spaces, inside this checkout', () => {
    const path = interpreter()
    expect(path).not.toMatch(/\s/)
    // In the checkout, so a stand-in's command line names its worktree (worktree.mjs clean finds strays by that).
    expect(realpathSync(join(path, '..', '..'))).toBe(ROOT)
    expect(realpathSync(path)).toBe(realpathSync(process.execPath))
  })

  it('makes an executable whose #! line is the interpreter, and that runs its script on that node', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'node-launcher-'))
    dirs.push(dir)
    const script = join(dir, 'echo.mjs')
    writeFileSync(script, 'console.log(JSON.stringify({ execPath: process.execPath, args: process.argv.slice(2) }))\n')

    const bin = nodeLauncher(script, 'echo')

    expect(readFileSync(bin, 'utf8').split('\n')[0]).toBe(`#!${interpreter()}`)
    const { stdout } = await promisify(execFile)(bin, ['a b', 'c'])
    expect(JSON.parse(stdout)).toEqual({ execPath: process.execPath, args: ['a b', 'c'] })
  })
})
