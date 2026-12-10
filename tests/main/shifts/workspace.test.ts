// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { changedPaths } from '../../../src/main/shifts/workspace'

// `git status --porcelain=v2 -z` read into paths: each entry ends in a NUL, and a rename's original path is an entry of
// its own after it. The real-git case is in workspace.process.test.ts.

const H = '0123456789abcdef0123456789abcdef01234567'
const status = (...entries: string[]) => entries.map((e) => `${e}\0`).join('')
const changed = (xy: string, path: string) => `1 ${xy} N... 100644 100644 100644 ${H} ${H} ${path}`
const renamed = (score: string, path: string, original: string) => [`2 R. N... 100644 100644 100644 ${H} ${H} ${score} ${path}`, original]
const unmerged = (path: string) => `u UU N... 100644 100644 100644 100644 ${H} ${H} ${H} ${path}`

describe('changedPaths', () => {
  it('reads an ordinary change, staged or not', () => {
    expect(changedPaths(status(changed('.M', 'src/app.ts'), changed('M.', 'README.md'), changed('.D', 'gone.txt')))).toEqual(['src/app.ts', 'README.md', 'gone.txt'])
  })

  it('reads an untracked file', () => {
    expect(changedPaths(status('? notes/todo.md'))).toEqual(['notes/todo.md'])
  })

  it("keeps a rename's or copy's new path and skips its original, even one that looks like an entry", () => {
    expect(changedPaths(status(...renamed('R100', 'lib/new.ts', 'lib/old.ts')))).toEqual(['lib/new.ts'])
    expect(changedPaths(status(`2 C. N... 100644 100644 100644 ${H} ${H} C75 copy.ts`, 'orig.ts'))).toEqual(['copy.ts'])
    expect(changedPaths(status(...renamed('R100', 'new.txt', '? old.txt'), '? after.txt'))).toEqual(['new.txt', 'after.txt'])
    expect(changedPaths(status(...renamed('R087', 'b.txt', changed('.M', 'a.txt'))))).toEqual(['b.txt'])
  })

  it('reads an unmerged path', () => {
    expect(changedPaths(status(unmerged('conflict.txt')))).toEqual(['conflict.txt'])
  })

  it("keeps a path's own spaces, leading, inner and trailing", () => {
    expect(changedPaths(status(changed('.M', 'dir with space/file  name.txt'), '? a b.txt ', ...renamed('R100', ' new name', 'old name'), unmerged('both sides.txt')))).toEqual([
      'dir with space/file  name.txt',
      'a b.txt ',
      ' new name',
      'both sides.txt',
    ])
  })

  it('is empty for empty output, and skips headers and ignored files', () => {
    expect(changedPaths('')).toEqual([])
    expect(changedPaths(status('# branch.oid abc', '! build/out.js', '? kept.txt'))).toEqual(['kept.txt'])
  })

  it("reads every kind in one listing, in git's order", () => {
    const out = status(changed('.M', 'a.txt'), ...renamed('R100', 'c-new.txt', 'b-old.txt'), unmerged('m.txt'), '? sub/deep/new file.txt')
    expect(changedPaths(out)).toEqual(['a.txt', 'c-new.txt', 'm.txt', 'sub/deep/new file.txt'])
  })
})
