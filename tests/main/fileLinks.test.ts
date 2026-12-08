// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { openLink, resolveFileHref, revealLink } from '../../src/main/fileLinks'

const HOME = '/Users/chad'

describe('resolveFileHref', () => {
  it('reads absolute, home, file: and folder-relative links, dropping the line an agent points at', () => {
    expect(resolveFileHref('/Users/chad/drafts/front-door.md', null, HOME)).toBe('/Users/chad/drafts/front-door.md')
    expect(resolveFileHref('~/notes/a.md', null, HOME)).toBe('/Users/chad/notes/a.md')
    expect(resolveFileHref('file:///Users/chad/My%20Notes/a.md#top', null, HOME)).toBe('/Users/chad/My Notes/a.md')
    expect(resolveFileHref('src/a.ts#L12', '~/work/vale', HOME)).toBe('/Users/chad/work/vale/src/a.ts')
    expect(resolveFileHref('src/a.ts#L12-L20', '/repo', HOME)).toBe('/repo/src/a.ts')
    expect(resolveFileHref('src/a.ts:42:7', '/repo', HOME)).toBe('/repo/src/a.ts')
    expect(resolveFileHref('README.md:12', '/repo', HOME)).toBe('/repo/README.md')
    expect(resolveFileHref('src/a.ts:12-20', '/repo', HOME)).toBe('/repo/src/a.ts')
    expect(resolveFileHref('a.ts:L12', '/repo', HOME)).toBe('/repo/a.ts')
    expect(resolveFileHref('docs/a.md?plain=1', '/repo', HOME)).toBe('/repo/docs/a.md')
    expect(resolveFileHref('file:///Users/chad/a.ts:12', null, HOME)).toBe('/Users/chad/a.ts')
    expect(resolveFileHref('file://localhost/Users/chad/a.ts#L12', null, HOME)).toBe('/Users/chad/a.ts')
    expect(resolveFileHref('../b/My%20File.md', '/repo/app', HOME)).toBe('/repo/b/My File.md')
    expect(resolveFileHref('100%done.md', '/repo', HOME)).toBe('/repo/100%done.md')
  })

  it('names no file for another scheme, an anchor, a remote file: URL, a relative link without a folder, or junk', () => {
    expect(resolveFileHref('mailto:a@b.co', '/repo', HOME)).toBeNull()
    expect(resolveFileHref('vscode://file/x', '/repo', HOME)).toBeNull()
    expect(resolveFileHref('#section', '/repo', HOME)).toBeNull()
    expect(resolveFileHref('file://evil.example/share/a.md', null, HOME)).toBeNull()
    expect(resolveFileHref('file://~/notes.md', null, HOME)).toBeNull()
    expect(resolveFileHref('src/a.ts', null, HOME)).toBeNull()
    expect(resolveFileHref('src/a.ts', 'relative/folder', HOME)).toBeNull()
    expect(resolveFileHref('', '/repo', HOME)).toBeNull()
    expect(resolveFileHref('/a\0b', null, HOME)).toBeNull()
    expect(resolveFileHref(42, null, HOME)).toBeNull()
  })
})

describe('openLink', () => {
  const deps = (entry: { dir?: boolean } | null, openResult = '', links: Record<string, string> = {}) => ({
    home: HOME,
    realpath: vi.fn(async (p: string) => links[p] ?? p),
    stat: vi.fn(async () => {
      if (!entry) throw new Error('ENOENT')
      return { isDirectory: () => entry.dir === true }
    }),
    openPath: vi.fn(async () => openResult),
    reveal: vi.fn(),
    openWeb: vi.fn(async () => {}),
    openSession: vi.fn(),
  })

  it('sends a web link to the browser and touches no file', async () => {
    const d = deps({})
    await openLink('https://docs.google.com/document/d/1/edit?usp=drivesdk', '~/work', d)
    expect(d.openWeb).toHaveBeenCalledWith('https://docs.google.com/document/d/1/edit?usp=drivesdk')
    expect(d.realpath).not.toHaveBeenCalled()
    expect(d.openPath).not.toHaveBeenCalled()
  })

  it("shows a session's orbit:// link in Orbit and touches no file or browser", async () => {
    const d = deps({})
    const url = 'orbit://session/claude/861b72b9-647e-4c1d-9902-2dae233feda9'
    await openLink(url, '~/work', d)
    expect(d.openSession).toHaveBeenCalledWith(url)
    expect(d.openWeb).not.toHaveBeenCalled()
    expect(d.realpath).not.toHaveBeenCalled()
    // Its failure (no such session) is the link's failure, for the thread to show.
    d.openSession.mockImplementation(() => {
      throw new Error('Orbit lists no claude session x')
    })
    await expect(openLink('orbit://session/claude/x', null, d)).rejects.toThrow('Orbit lists no claude session x')
  })

  it('opens a document or source file in its default app', async () => {
    const d = deps({})
    await openLink('/Users/chad/drafts/front-door.md', null, d)
    expect(d.openPath).toHaveBeenCalledWith('/Users/chad/drafts/front-door.md')
    expect(d.reveal).not.toHaveBeenCalled()
    await openLink('src/App.TSX', '~/work', d)
    expect(d.openPath).toHaveBeenLastCalledWith('/Users/chad/work/src/App.TSX')
  })

  it('opens a plain folder in Finder, and a document saved as a package in its app', async () => {
    const d = deps({ dir: true })
    await openLink('~/work/vale', null, d)
    expect(d.openPath).toHaveBeenCalledWith('/Users/chad/work/vale')
    await openLink('~/Documents/deck.key', null, d)
    expect(d.openPath).toHaveBeenLastCalledWith('/Users/chad/Documents/deck.key')
    expect(d.reveal).not.toHaveBeenCalled()
  })

  it('reveals, never opens, anything that could run: an app or other bundle, a script, an unknown type or folder', async () => {
    for (const [href, entry] of [
      ['/Applications/Evil.app', { dir: true }],
      ['/tmp/run.command', {}],
      ['/tmp/setup.sh', {}],
      ['/tmp/tool.py', {}],
      ['/tmp/a.unknownext', {}],
      ['/tmp/noext', {}],
      ['/tmp/Installer.pkg', { dir: true }],
      ['/Applications/Unknown.thirdpartybundle', { dir: true }],
    ] as const) {
      const d = deps(entry)
      await openLink(href, null, d)
      expect(d.openPath, href).not.toHaveBeenCalled()
      expect(d.reveal, href).toHaveBeenCalledWith(href)
    }
  })

  it('judges and opens the real file behind a symlink, so a .md link to an app or script is revealed', async () => {
    const toApp = deps({ dir: true }, '', { '/tmp/notes.md': '/Applications/Evil.app' })
    await openLink('/tmp/notes.md', null, toApp)
    expect(toApp.openPath).not.toHaveBeenCalled()
    expect(toApp.reveal).toHaveBeenCalledWith('/Applications/Evil.app')
    const toScript = deps({}, '', { '/tmp/notes.md': '/tmp/run.command' })
    await openLink('/tmp/notes.md', null, toScript)
    expect(toScript.openPath).not.toHaveBeenCalled()
    expect(toScript.reveal).toHaveBeenCalledWith('/tmp/run.command')
    const toDoc = deps({}, '', { '/Users/chad/latest.md': '/Users/chad/drafts/v3.md' })
    await openLink('/Users/chad/latest.md', null, toDoc)
    expect(toDoc.openPath).toHaveBeenCalledWith('/Users/chad/drafts/v3.md')
  })

  it("says why when the file is missing, the link names no file, or the app would not open it", async () => {
    await expect(openLink('/nope/a.md', null, deps(null))).rejects.toThrow('No file at /nope/a.md')
    await expect(openLink('src/a.ts', null, deps({}))).rejects.toThrow('Orbit cannot tell which file src/a.ts is')
    await expect(openLink('mailto:a@b.co', '/repo', deps({}))).rejects.toThrow('Orbit cannot tell which file mailto:a@b.co is')
    await expect(openLink('/a.md', null, deps({}, 'No application knows how to open it'))).rejects.toThrow(
      'No application knows how to open it',
    )
  })
})

describe('revealLink', () => {
  const deps = (exists: boolean, links: Record<string, string> = {}) => ({
    home: HOME,
    realpath: vi.fn(async (p: string) => links[p] ?? p),
    stat: vi.fn(async () => {
      if (!exists) throw new Error('ENOENT')
      return { isDirectory: () => false }
    }),
    reveal: vi.fn(),
  })

  it('reveals the file a link names in Finder, whatever its type, resolved as a click resolves it', async () => {
    const d = deps(true)
    await revealLink('out/chart.png#L1', '~/work', d)
    expect(d.reveal).toHaveBeenCalledWith('/Users/chad/work/out/chart.png')
    await revealLink('/Users/chad/drafts/front-door.md', null, d)
    expect(d.reveal).toHaveBeenLastCalledWith('/Users/chad/drafts/front-door.md')
  })

  it('reveals the real file behind a symlink', async () => {
    const d = deps(true, { '/Users/chad/latest.png': '/Users/chad/renders/v3.png' })
    await revealLink('~/latest.png', null, d)
    expect(d.reveal).toHaveBeenCalledWith('/Users/chad/renders/v3.png')
  })

  it('says why when nothing is there or the link names no file, revealing nothing', async () => {
    const missing = deps(false)
    await expect(revealLink('/nope/a.png', null, missing)).rejects.toThrow('No file at /nope/a.png')
    const none = deps(true)
    await expect(revealLink('a.png', null, none)).rejects.toThrow('Orbit cannot tell which file a.png is')
    await expect(revealLink('https://x.example/a.png', null, none)).rejects.toThrow('Orbit cannot tell which file https://x.example/a.png is')
    expect(missing.reveal).not.toHaveBeenCalled()
    expect(none.reveal).not.toHaveBeenCalled()
  })
})
