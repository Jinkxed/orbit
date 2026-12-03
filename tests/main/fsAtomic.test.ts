// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeFileAtomicSync } from '../../src/main/fsAtomic'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-atomic-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('writeFileAtomicSync', () => {
  it('replaces the file whole with the mode asked for, and leaves no temp file', () => {
    const path = join(dir, 'record.json')
    writeFileAtomicSync(path, 'first', 0o600)
    writeFileAtomicSync(path, 'second', 0o600)
    expect(readFileSync(path, 'utf8')).toBe('second')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['record.json'])
  })

  it('does not make a missing folder', () => {
    expect(() => writeFileAtomicSync(join(dir, 'gone', 'state.json'), '{}', 0o600)).toThrow(/ENOENT/)
    expect(readdirSync(dir)).toEqual([])
  })

  it('throws and removes its temp file when the rename fails', () => {
    // A folder that is not empty where the file should go: a file cannot be renamed over it.
    const path = join(dir, 'taken')
    mkdirSync(join(path, 'inner'), { recursive: true })
    expect(() => writeFileAtomicSync(path, 'data', 0o600)).toThrow()
    expect(readdirSync(dir)).toEqual(['taken'])
  })
})
