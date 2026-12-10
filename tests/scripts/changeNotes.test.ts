// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { commits, INTERNAL_TRAILER, loadRewrites, noteFor, notesOf, SUMMARY_LIMIT, summaryProblem } from '../../scripts/changeNotes.mjs'
import { git } from './run'

const SHA = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
/** One public commit: a ship summary that changed code. */
const shipped = (message: string, files = ['src/main/app.ts'], sha = SHA) => ({ sha, message, files })

describe('the note for a public commit', () => {
  it('is the summary with its whitespace and line breaks collapsed', () => {
    expect(noteFor(shipped('  Search stays\n\nanchored   at the right.\n'), {})).toBe('Search stays anchored at the right.')
  })

  it('is left out when its last paragraph is Release-note: none, which ship --internal adds', () => {
    expect(noteFor(shipped(`Tests wait on the process\n\n${INTERNAL_TRAILER}\n`), {})).toBeNull()
    // A summary that is only those words is a summary: there is no paragraph before it.
    expect(noteFor(shipped(INTERNAL_TRAILER), {})).toBe(INTERNAL_TRAILER)
  })

  it('is left out when the commit changed only docs, and kept when it changed anything else too', () => {
    expect(noteFor(shipped('The README explains signing', ['README.md', 'docs/site/index.html']), {})).toBeNull()
    expect(noteFor(shipped('Signing works', ['README.md', 'scripts/release.mjs']), {})).toBe('Signing works')
    // No files (a test repo's empty commit) is not docs only.
    expect(noteFor(shipped('Empty', []), {})).toBe('Empty')
  })

  it("is its rewrite when release-note-rewrites.json names its SHA, before every other rule, and left out for null", () => {
    const rewrites = { [SHA]: '  You can widen a thread\nto fill the window. ', [OTHER]: null }
    expect(noteFor(shipped('Wide mode: a button beside Terminal (TOOL-9)', ['docs/a.md']), rewrites)).toBe('You can widen a thread to fill the window.')
    expect(noteFor(shipped('Wide mode', ['src/a.ts'], OTHER), rewrites)).toBeNull()
    // A rewrite overrides the internal trailer too: the rewrite is the later word.
    expect(noteFor(shipped(`Wide mode\n\n${INTERNAL_TRAILER}`), rewrites)).toBe('You can widen a thread to fill the window.')
    expect(noteFor(shipped('Not rewritten', ['src/a.ts'], 'c'.repeat(40)), rewrites)).toBe('Not rewritten')
  })

  it('lists the notes of commits in order, without the ones left out', () => {
    const list = [shipped('First'), shipped('Docs', ['docs/x.md']), shipped(`Internal\n\n${INTERNAL_TRAILER}`), shipped('Second')]
    expect(notesOf(list, {})).toEqual(['First', 'Second'])
  })
})

describe('the rewrites file', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const file = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-rewrites-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'rewrites.json'), text)
    return join(dir, 'rewrites.json')
  }

  it("is the repo's own: every key a public commit's full SHA, every value null or a note ship would accept", () => {
    const rewrites = loadRewrites()
    expect(Object.keys(rewrites).length).toBeGreaterThan(0)
    for (const [sha, note] of Object.entries(rewrites)) {
      expect(sha).toMatch(/^[0-9a-f]{40}$/)
      if (note === null) continue
      expect(typeof note, sha).toBe('string')
      expect(summaryProblem(note as string), `${sha}: ${note}`).toBeNull()
    }
  })

  it('reads entries of notes and nulls', () => {
    expect(loadRewrites(file(JSON.stringify({ [SHA]: 'A note', [OTHER]: null })))).toEqual({ [SHA]: 'A note', [OTHER]: null })
  })

  it('throws when it is not one object, so a broken file never reads as no rewrites', () => {
    expect(() => loadRewrites(file('[]'))).toThrow('must hold one object')
    expect(() => loadRewrites(file('null'))).toThrow('must hold one object')
    expect(() => loadRewrites(file('{'))).toThrow()
  })
})

describe('a ship summary', () => {
  it('passes as one or two short sentences', () => {
    expect(summaryProblem('You can widen a thread to fill the window.')).toBeNull()
    expect(summaryProblem('You can widen a thread. Settings sets the default width')).toBeNull()
    // Dots inside a word or version are not sentence ends.
    expect(summaryProblem('Orbit 0.1.110 opens links like file://a.b in their app.')).toBeNull()
    expect(summaryProblem('x'.repeat(SUMMARY_LIMIT))).toBeNull()
    // An abbreviation ends no sentence, before a lowercase word or a capital one.
    expect(summaryProblem('Adds a bell (e.g. for updates) vs. a toast. It shows notes.')).toBeNull()
    expect(summaryProblem('Compare formats, e.g. Markdown and HTML. Pick a default.')).toBeNull()
    expect(summaryProblem('Pick Markdown vs. HTML, i.e. The one you read. Cf. Settings for more.')).toBeNull()
    // Characters are counted by code point: an emoji is one, though JavaScript's length says two.
    expect(summaryProblem(`${'x'.repeat(SUMMARY_LIMIT - 1)}\u{1F680}`)).toBeNull()
  })

  it('is refused over 200 characters, past two sentences, or with an em dash, saying how to write one', () => {
    expect(summaryProblem('x'.repeat(SUMMARY_LIMIT + 1))).toContain('it is 201 characters, over 200')
    expect(summaryProblem('One. Two! Three?')).toContain('it is 3 sentences, over two')
    // etc. usually ends its sentence, so it is no exception.
    expect(summaryProblem('Search now includes chats, files, etc. Open a result. Press Escape to return.')).toContain('it is 3 sentences, over two')
    expect(summaryProblem(`${'x'.repeat(SUMMARY_LIMIT)}\u{1F680}`)).toContain('it is 201 characters, over 200')
    // Every problem is named, joined in one message.
    expect(summaryProblem(`${'x'.repeat(SUMMARY_LIMIT)} \u2014 A. B. C.`)).toContain('but it is 211 characters, over 200, it is 3 sentences, over two, it has an em dash.')
    const problem = summaryProblem('Wide mode \u2014 a new button')
    expect(problem).toContain('it has an em dash')
    expect(problem).toContain('the summary is the release note people using Orbit read')
    expect(problem).toContain('ships with --internal')
  })
})

describe('commits', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('reads every commit in one pass, oldest first, with its message and files, a rename by both names', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'orbit-change-notes-'))
    dirs.push(repo)
    await git(repo, 'init', '-q', '-b', 'main')
    appendFileSync(join(repo, '.git', 'config'), '[user]\n\temail = test@example.com\n\tname = Test\n[commit]\n\tgpgSign = false\n')
    const commit = async (message: string) => {
      await git(repo, 'add', '-A')
      await git(repo, 'commit', '-q', '--allow-empty', '-m', message)
    }
    const write = (path: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), `${path}\n`)
    }
    write('src/a.ts')
    write('docs/b.md')
    await commit('First\n\nwith a body')
    await git(repo, 'mv', 'src/a.ts', 'docs/a.md')
    await commit(`Moved\n\n${INTERNAL_TRAILER}`)
    // Names git would quote in a plain listing (a non-ASCII letter, a quote and a tab), and one holding the bytes 0x1e
    // and 0x1f, which a listing framed by them would split.
    write('docs/site/café.html')
    write('docs/say "hi"\there.md')
    write('docs/a\u001eb\u001fc.md')
    await commit('The website has a page in French')
    // A commit with no files between two that have them.
    await commit('Nothing changed')
    write('src/d.ts')
    await commit('Last')

    const list = commits(['HEAD'], repo)
    expect(list.map(({ message, files }) => ({ message, files }))).toEqual([
      { message: 'First\n\nwith a body\n', files: ['docs/b.md', 'src/a.ts'] },
      { message: `Moved\n\n${INTERNAL_TRAILER}\n`, files: ['docs/a.md', 'src/a.ts'] },
      { message: 'The website has a page in French\n', files: ['docs/a\u001eb\u001fc.md', 'docs/say "hi"\there.md', 'docs/site/café.html'] },
      { message: 'Nothing changed\n', files: [] },
      { message: 'Last\n', files: ['src/d.ts'] },
    ])
    expect(list[1]?.parents).toEqual([list[0]?.sha])
    expect(list[0]?.parents).toEqual([])
    expect(list[0]?.sha).toBe(await git(repo, 'rev-parse', 'HEAD~4'))
    // The move took code out of src/, so it is not docs only.
    expect(noteFor({ ...list[1]!, message: 'Moved' }, {})).toBe('Moved')
    // Read by their real names, those paths are docs, so the commit is left out.
    expect(noteFor(list[2]!, {})).toBeNull()
  })
})
