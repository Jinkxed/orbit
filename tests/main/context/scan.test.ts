// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { filesChangedInRun } from '../../../src/main/context/scan'
import type { NormalizedEvent } from '../../../src/shared/types'

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-scan-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const touch = (path: string, at: Date) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, 'x')
  utimesSync(path, at, at)
}

describe('filesChangedInRun', () => {
  it('finds files written in the home folder since run start', async () => {
    const home = join(root, 'home')
    const start = new Date('2026-11-25T12:00:00Z')
    touch(join(home, 'old.md'), new Date('2026-11-25T11:00:00Z'))
    touch(join(home, 'new.md'), new Date('2026-11-25T12:00:00Z'))
    touch(join(home, 'sub', 'deep.md'), new Date('2026-11-25T12:30:00Z'))
    touch(join(home, '.git', 'HEAD'), new Date('2026-11-25T12:30:00Z'))
    touch(join(home, 'node_modules', 'p', 'i.js'), new Date('2026-11-25T12:30:00Z'))
    const { paths: files } = await filesChangedInRun({ sinceMs: Date.parse(start.toISOString()), folder: home }, [], home, 'background')
    expect(files).toEqual([join(home, 'new.md'), join(home, 'sub', 'deep.md')])
  })

  it('includes tool-reported paths in a project folder and ignores node_modules', async () => {
    const home = join(root, 'home')
    const project = join(root, 'project')
    mkdirSync(home)
    touch(join(project, 'src', 'a.ts'), new Date('2020-01-01T00:00:00Z'))
    const events: NormalizedEvent[] = [
      { type: 'tool.started', name: 'Write', summary: 'x', paths: [join(project, 'src', 'a.ts')] },
      { type: 'tool.started', name: 'Edit', summary: 'x', paths: [join(project, 'src', 'a.ts')] },
      { type: 'tool.started', name: 'file change', summary: 'x', paths: [join(project, 'node_modules', 'x', 'i.js'), join(project, '.git', 'config'), 'rel.txt'] },
      { type: 'tool.started', name: 'Read', summary: join(project, 'read-only.ts') },
      { type: 'message', role: 'assistant', text: 'hi', final: true },
      // A subagent's write.
      { type: 'files.written', paths: [join(project, 'src', 'b.ts')] },
    ]
    const { paths: files } = await filesChangedInRun({ sinceMs: Date.parse('2026-11-25T12:00:00Z'), folder: project }, events, home, 'background')
    expect(files).toEqual([join(project, 'rel.txt'), join(project, 'src', 'a.ts'), join(project, 'src', 'b.ts')])
  })

  it('keeps a tool-reported path in dist or build: only .git and node_modules are skipped for tool paths', async () => {
    const home = join(root, 'home')
    const project = join(root, 'project')
    mkdirSync(home)
    touch(join(project, 'dist', 'report.md'), new Date('2020-01-01T00:00:00Z'))
    const events: NormalizedEvent[] = [
      { type: 'tool.started', name: 'Write', summary: 'x', paths: [join(project, 'dist', 'report.md'), join(project, 'build', 'out.txt')] },
    ]
    const { paths } = await filesChangedInRun({ sinceMs: Date.parse('2026-11-25T12:00:00Z'), folder: project }, events, home, 'background')
    expect(paths).toEqual([join(project, 'build', 'out.txt'), join(project, 'dist', 'report.md')])
  })

  it('skips dist, build and other bulky folders in the home walk', async () => {
    const home = join(root, 'home')
    const at = new Date('2026-11-25T12:30:00Z')
    for (const d of ['dist', 'build', '.venv', 'venv', '__pycache__', '.next', '.cache', 'target', 'coverage', '.turbo']) touch(join(home, d, 'f.txt'), at)
    touch(join(home, 'keep.md'), at)
    const r = await filesChangedInRun({ sinceMs: Date.parse('2026-11-25T12:00:00Z'), folder: home }, [], home, 'background')
    expect(r).toEqual({ paths: [join(home, 'keep.md')], truncated: false })
  })

  it('caps the files examined and reports truncation', async () => {
    const home = join(root, 'home')
    const at = new Date('2026-11-25T12:30:00Z')
    for (let i = 0; i < 5005; i++) touch(join(home, `f${i}.txt`), at)
    const r = await filesChangedInRun({ sinceMs: Date.parse('2026-11-25T12:00:00Z'), folder: home }, [], home, 'background')
    expect(r.truncated).toBe(true)
    expect(r.paths.length).toBeLessThanOrEqual(5000)
    // Writes and walks 5005 files: past vitest's 5s default when the machine is busy (seen under parallel suites).
  }, 30_000)

  it('does not drop a home that lives under a node_modules or .git parent', async () => {
    const home = join(root, 'node_modules', '.git', 'home')
    touch(join(home, 'a.md'), new Date('2026-11-25T12:30:00Z'))
    const events: NormalizedEvent[] = [{ type: 'tool.started', name: 'Write', summary: '', paths: [join(home, 'b.md')] }]
    const r = await filesChangedInRun({ sinceMs: Date.parse('2026-11-25T12:00:00Z'), folder: home }, events, home, 'background')
    expect(r.paths).toEqual([join(home, 'a.md'), join(home, 'b.md')])
  })

  it('resolves a project folder that is a symlink', async () => {
    const real = join(root, 'real-project')
    mkdirSync(real)
    const link = join(root, 'link-project')
    symlinkSync(real, link)
    const home = join(root, 'home')
    mkdirSync(home)
    const events: NormalizedEvent[] = [
      { type: 'tool.started', name: 'Write', summary: '', paths: [join(link, 'a.txt'), 'b.txt', join(link, 'node_modules', 'x.js')] },
    ]
    const r = await filesChangedInRun({ sinceMs: Date.parse('2026-11-25T12:00:00Z'), folder: link }, events, home, 'background')
    expect(r.paths).toEqual([join(real, 'a.txt'), join(real, 'b.txt')])
  })
})

describe('filesChangedInRun and folders background work may not touch', () => {
  it('for background work, walks, resolves and lists nothing in one: not the home, not the run folder, not a tool path', async () => {
    const guarded = join(root, 'guarded')
    const home = join(guarded, 'home')
    const open = join(root, 'open')
    const at = new Date('2026-11-25T12:30:00Z')
    touch(join(home, 'new.md'), at)
    // The run folder is a link there to a folder outside: never resolved, so a path relative to it stays there.
    touch(join(root, 'run-target', 'rel.txt'), at)
    symlinkSync(join(root, 'run-target'), join(guarded, 'run'))
    touch(join(guarded, 'elsewhere', 'abs.txt'), at)
    touch(join(open, 'kept.txt'), at)
    const asked: string[] = []
    setBackgroundAccess((path) => {
      asked.push(path)
      return !path.startsWith(guarded)
    })
    const events: NormalizedEvent[] = [
      { type: 'tool.started', name: 'Write', summary: 'x', paths: ['rel.txt', join(guarded, 'elsewhere', 'abs.txt'), join(open, 'kept.txt')] },
    ]
    const r = await filesChangedInRun({ sinceMs: Date.parse('2026-11-25T12:00:00Z'), folder: join(guarded, 'run') }, events, home, 'background')
    expect(r.paths).toEqual([join(open, 'kept.txt')])
    expect(asked).toEqual([home, join(guarded, 'run'), join(guarded, 'run', 'rel.txt'), join(guarded, 'elsewhere', 'abs.txt'), join(open, 'kept.txt')])
    // For user work all of it is read.
    const user = await filesChangedInRun({ sinceMs: Date.parse('2026-11-25T12:00:00Z'), folder: join(guarded, 'run') }, events, home, 'user')
    expect(user.paths).toEqual([join(guarded, 'elsewhere', 'abs.txt'), join(home, 'new.md'), join(open, 'kept.txt'), join(root, 'run-target', 'rel.txt')])
  })
})
