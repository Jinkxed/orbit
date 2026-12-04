// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { lstat, readlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isOffLimits, MAX_LOCAL_IMAGE_BYTES, readImageFile, serveLocalImage, thumbnailMayTouch, type Entry, type LocalImageDeps } from '../../src/main/localImages'
import { localImageUrl } from '../../src/shared/localImages'

let root: string
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'

beforeEach(() => {
  // Real paths throughout: on macOS the temp folder is behind a symlink (/var to /private/var).
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-local-image-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Real fs under `root` as home, every path allowed, each call recorded, failures logged to a spy. */
const deps = (over: Partial<LocalImageDeps> = {}) => ({
  home: root,
  mayTouch: vi.fn((_path: string): boolean | Promise<boolean> => true),
  lstat: vi.fn((path: string): Promise<Entry> => lstat(path)),
  readlink: vi.fn((path: string) => readlink(path)),
  readImage: vi.fn((path: string, max: number) => readImageFile(path, max)),
  log: vi.fn(),
  ...over,
})

/** Lets every pending promise and I/O callback run. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

// Only the request's URL is read; a plain object carries one a Request refuses to parse.
const serve = (url: string, d: LocalImageDeps = deps()) => serveLocalImage({ url } as Request, d)
const get = (href: string, folder: string | null = null, d: LocalImageDeps = deps()) => serve(localImageUrl(href, folder), d)

/** A 404 with no body. */
async function expectNotFound(res: Response): Promise<void> {
  expect(res.status).toBe(404)
  expect(await res.text()).toBe('')
}

/** The paths a dep touched, in order. */
const touched = (fn: unknown) => (fn as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c[0])

describe('serveLocalImage', () => {
  it('serves an image by absolute path as its bytes with its type, never cached', async () => {
    writeFileSync(join(root, 'chart.png'), PNG)
    const res = await get(join(root, 'chart.png'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('image/png')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true)
  })

  it('shows the file as it is now when an agent writes a new render under the same name', async () => {
    const path = join(root, 'render.svg')
    writeFileSync(path, SVG)
    expect(await (await get(path)).text()).toBe(SVG)
    writeFileSync(path, SVG.replace('width="1"', 'width="2"'))
    expect(await (await get(path)).text()).toContain('width="2"')
  })

  it('resolves a relative link against its folder, a ~/ link against home, and a file: URL, as a click does', async () => {
    mkdirSync(join(root, 'work', 'out'), { recursive: true })
    writeFileSync(join(root, 'work', 'out', 'plot.svg'), SVG)
    const relative = await get('out/plot.svg#L1', join(root, 'work'))
    expect(relative.status).toBe(200)
    expect(relative.headers.get('Content-Type')).toBe('image/svg+xml')
    expect(await relative.text()).toBe(SVG)
    // The folder as a thread names it, under ~.
    expect(await (await get('out/plot.svg', '~/work')).text()).toBe(SVG)

    mkdirSync(join(root, 'shots'))
    writeFileSync(join(root, 'shots', 'Screen Shot.JPG'), PNG)
    const home = await get('~/shots/Screen Shot.JPG')
    expect(home.status).toBe(200)
    expect(home.headers.get('Content-Type')).toBe('image/jpeg')
    expect(Buffer.from(await home.arrayBuffer()).equals(PNG)).toBe(true)

    const fileUrl = await get(`file://${join(root, 'shots', 'Screen%20Shot.JPG')}`)
    expect(fileUrl.status).toBe(200)
    expect(Buffer.from(await fileUrl.arrayBuffer()).equals(PNG)).toBe(true)
  })

  it('is a 404 for a relative link with no folder to resolve against', async () => {
    writeFileSync(join(root, 'a.png'), PNG)
    await expectNotFound(await get('a.png', null))
  })

  it('is a 404 for a file without an image extension, reading nothing', async () => {
    writeFileSync(join(root, 'notes.txt'), 'secret')
    const d = deps()
    await expectNotFound(await get(join(root, 'notes.txt'), null, d))
    expect(d.readImage).not.toHaveBeenCalled()
  })

  it('judges the real file: a .png symlink to a text file is a 404, relative and absolute links to an image are served', async () => {
    writeFileSync(join(root, 'secret.txt'), 'secret')
    symlinkSync(join(root, 'secret.txt'), join(root, 'x.png'))
    const d = deps()
    await expectNotFound(await get(join(root, 'x.png'), null, d))
    expect(d.readImage).not.toHaveBeenCalled()

    mkdirSync(join(root, 'renders'))
    writeFileSync(join(root, 'renders', 'real.png'), PNG)
    symlinkSync(join(root, 'renders', 'real.png'), join(root, 'latest.png'))
    symlinkSync('renders/real.png', join(root, 'relative.png'))
    // A folder reached through a link, then a file in it; a link whose target steps back out with `..`.
    symlinkSync('renders', join(root, 'current'))
    mkdirSync(join(root, 'nested'))
    symlinkSync('../renders/real.png', join(root, 'nested', 'up.png'))
    for (const path of ['latest.png', 'relative.png', 'current/real.png', 'nested/up.png']) {
      const res = await get(join(root, path))
      expect(res.status, path).toBe(200)
      expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true)
    }
  })

  it('is a 404 for links that loop, reading nothing', async () => {
    symlinkSync(join(root, 'b.png'), join(root, 'a.png'))
    symlinkSync(join(root, 'a.png'), join(root, 'b.png'))
    const d = deps()
    await expectNotFound(await get(join(root, 'a.png'), null, d))
    expect(d.readImage).not.toHaveBeenCalled()
    expect(d.log).not.toHaveBeenCalled()
  })

  it('is a 404 for a folder named like an image', async () => {
    mkdirSync(join(root, 'a.png'))
    await expectNotFound(await get(join(root, 'a.png')))
  })

  it('reads only a regular file, through no final link, within the size limit (readImageFile)', async () => {
    writeFileSync(join(root, 'a.png'), PNG)
    expect((await readImageFile(join(root, 'a.png'), PNG.length))!.equals(PNG)).toBe(true)
    expect(await readImageFile(join(root, 'a.png'), PNG.length - 1)).toBeNull()
    mkdirSync(join(root, 'dir.png'))
    expect(await readImageFile(join(root, 'dir.png'), 1000)).toBeNull()
    // A link swapped in where the checked file was is refused, never followed.
    symlinkSync(join(root, 'a.png'), join(root, 'swapped.png'))
    await expect(readImageFile(join(root, 'swapped.png'), 1000)).rejects.toMatchObject({ code: 'ELOOP' })
    // A named pipe with no writer is no image, refused at once rather than waited on.
    execFileSync('/usr/bin/mkfifo', [join(root, 'pipe.png')])
    expect(await readImageFile(join(root, 'pipe.png'), 1000)).toBeNull()
  })

  it('is a quiet 404 for a missing file, and a logged one for a file that cannot be read', async () => {
    const gone = deps()
    await expectNotFound(await get(join(root, 'gone.png'), null, gone))
    expect(gone.log).not.toHaveBeenCalled()
    writeFileSync(join(root, 'locked.png'), PNG)
    const locked = deps({ readImage: vi.fn(async () => Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }))) })
    await expectNotFound(await get(join(root, 'locked.png'), null, locked))
    expect(locked.log).toHaveBeenCalledWith(`[orbit] could not show the image at ${join(root, 'locked.png')}: permission denied`)
  })

  it('never touches a path Orbit may not touch, a link into one included: each step is checked before it is touched', async () => {
    const guarded = join(root, 'Documents')
    mkdirSync(join(guarded, 'code'), { recursive: true })
    writeFileSync(join(guarded, 'code', 'plan.png'), PNG)
    const mayTouch = vi.fn((path: string) => path !== guarded && !path.startsWith(`${guarded}/`))

    const insideGuarded = (d: ReturnType<typeof deps>) => touched(d.lstat).some((p) => String(p).startsWith(`${guarded}/`))

    // The link itself is in the guarded folder: nothing inside it is touched.
    const inside = deps({ mayTouch })
    await expectNotFound(await get('~/Documents/code/plan.png', null, inside))
    expect(insideGuarded(inside)).toBe(false)
    expect(inside.readImage).not.toHaveBeenCalled()

    // A folder outside it that is a link into it (~/code -> ~/Documents/code): the link is read, its target never touched.
    symlinkSync(join(guarded, 'code'), join(root, 'code'))
    const through = deps({ mayTouch })
    await expectNotFound(await get(join(root, 'code', 'plan.png'), null, through))
    expect(touched(through.readlink)).toEqual([join(root, 'code')])
    expect(insideGuarded(through)).toBe(false)
    expect(through.readImage).not.toHaveBeenCalled()

    // Spellings a case-folding volume resolves but a string compare does not (`ſ` for `s`, case): the folder by
    // identity is the guarded one, so nothing inside it is touched however it is spelled. The volume's folding is
    // modeled here, so the test holds on a case-sensitive volume too.
    const folding = (path: string) => lstat(path.replace(/\/(Documentſ|DOCUMENTS)(?=\/|$)/, '/Documents'))
    for (const href of ['~/Documentſ/code/plan.png', '~/DOCUMENTS/code/plan.png']) {
      const spelled = deps({ mayTouch, lstat: vi.fn(folding) })
      await expectNotFound(await get(href, null, spelled))
      expect(touched(spelled.lstat).some((p) => String(p).toLowerCase().includes('/code')), href).toBe(false)
      expect(spelled.readImage, href).not.toHaveBeenCalled()
      // Refused as the guarded folder itself (found by identity), not as a name that is not there.
      expect(spelled.mayTouch, href).toHaveBeenCalledWith(guarded)
    }
  })

  it('refuses a guarded folder that is itself a link, by identity, before following it', async () => {
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'a.png'), PNG)
    symlinkSync(elsewhere, join(root, 'Documents'))
    const guarded = join(root, 'Documents')
    const mayTouch = vi.fn((path: string) => path !== guarded && !path.startsWith(`${guarded}/`))
    const folding = (path: string) => lstat(path.replace(/\/Documentſ(?=\/|$)/, '/Documents'))
    const d = deps({ mayTouch, lstat: vi.fn(folding) })
    await expectNotFound(await get('~/Documentſ/a.png', null, d))
    expect(mayTouch).toHaveBeenCalledWith(guarded)
    expect(d.readlink).not.toHaveBeenCalled()
    expect(d.readImage).not.toHaveBeenCalled()
  })

  it('waits on an answer mayTouch is still getting (a check of the folder under way), and touches nothing on a no', async () => {
    writeFileSync(join(root, 'a.png'), PNG)
    const ask = () => {
      let answer: (ok: boolean) => void = () => {}
      const pending = new Promise<boolean>((resolve) => (answer = resolve))
      return { pending, answer: (ok: boolean) => answer(ok) }
    }
    const yes = ask()
    const d = deps({ mayTouch: vi.fn(() => yes.pending) })
    const res = get(join(root, 'a.png'), null, d)
    await settle()
    expect(touched(d.lstat)).not.toContain(join(root, 'a.png'))
    expect(d.readImage).not.toHaveBeenCalled()
    yes.answer(true)
    expect((await res).status).toBe(200)

    const no = ask()
    const refused = deps({ mayTouch: vi.fn(() => no.pending) })
    const answered = get(join(root, 'a.png'), null, refused)
    await settle()
    no.answer(false)
    await expectNotFound(await answered)
    expect(touched(refused.lstat)).not.toContain(join(root, 'a.png'))
    expect(refused.readImage).not.toHaveBeenCalled()
  })

  it('never touches an off-limits root, where a touch reaches a server or asks Chad first', async () => {
    // Nothing under a root is touched; the roots themselves are looked up (an entry, not what is in it).
    const roots = ['/net', '/home', '/Network', '/Volumes', join(root, 'Library')]
    const underRoot = (d: ReturnType<typeof deps>) => touched(d.lstat).filter((p) => isOffLimits(String(p), root) && !roots.includes(String(p)))
    mkdirSync(join(root, 'Library', 'Containers', 'com.apple.mail'), { recursive: true })
    writeFileSync(join(root, 'Library', 'Containers', 'com.apple.mail', 'x.png'), PNG)
    for (const href of [
      '/net/attacker.example/x.png',
      '/home/x.png',
      '/Network/Servers/h/x.png',
      '/NET/h/x.png',
      '/Volumes/USB/x.png',
      // A spelling the filesystem folds (`ſ` for `s`) is the same folder by identity.
      '/Volumeſ/USB/x.png',
      '/System/Volumes/Data/net/h/x.png',
      'file:///net/h/x.png',
      // Other apps' data, mail and iCloud Drive live under ~/Library.
      '~/Library/Containers/com.apple.mail/x.png',
      '~/LIBRARY/Containers/com.apple.mail/x.png',
    ]) {
      // A case-folding volume's view of `/Volumeſ`, modeled so the test holds on any volume.
      const d = deps({ lstat: vi.fn((path: string) => lstat(path.replace(/^\/Volumeſ(?=\/|$)/, '/Volumes'))) })
      await expectNotFound(await get(href, null, d))
      expect(underRoot(d), href).toEqual([])
      expect(touched(d.lstat).some((p) => /usb|attacker|\/h$|containers/i.test(String(p))), href).toBe(false)
      expect(d.readImage, href).not.toHaveBeenCalled()
    }
    // A relative link whose folder is under one resolves there, so it is refused the same way.
    const d = deps()
    await expectNotFound(await get('x.png', '/net/h/share', d))
    expect(underRoot(d)).toEqual([])
    // A local link that leads into one: read, never followed.
    symlinkSync('/net/attacker.example/share', join(root, 'share'))
    const through = deps()
    await expectNotFound(await get(join(root, 'share', 'a.png'), null, through))
    expect(underRoot(through)).toEqual([])
    // A name that only starts like one is an ordinary folder.
    mkdirSync(join(root, 'network'))
    writeFileSync(join(root, 'network', 'ok.png'), PNG)
    expect((await get(join(root, 'network', 'ok.png'))).status).toBe(200)
  })

  it('checks the firmlinked spelling of a guarded folder as the folder itself', async () => {
    // A real home, so the walk reaches the guarded step; nothing inside Documents is touched.
    const home = homedir()
    const mayTouch = vi.fn((path: string) => !path.startsWith(`${home}/Documents`))
    const d = deps({ mayTouch })
    await expectNotFound(await get(`/System/Volumes/Data${home}/Documents/a.png`, null, d))
    expect(mayTouch).toHaveBeenCalledWith(`${home}/Documents`)
    expect(touched(d.lstat)).not.toContain(`/System/Volumes/Data${home}/Documents`)
  })

  it('is a 404 when readImage finds no regular file within the limit, which it is asked with', async () => {
    writeFileSync(join(root, 'huge.png'), PNG)
    const d = deps({ readImage: vi.fn(async () => null) })
    await expectNotFound(await get(join(root, 'huge.png'), null, d))
    expect(d.readImage).toHaveBeenCalledWith(join(root, 'huge.png'), MAX_LOCAL_IMAGE_BYTES)
  })
})

describe('thumbnailMayTouch', () => {
  const home = '/Users/me'
  const docs = '/Users/me/Documents/a.png'
  const checks = (pending: boolean, blocked: boolean, opened: boolean) => ({
    pending: vi.fn(() => pending),
    blocks: vi.fn(async () => blocked),
    opened: vi.fn(() => opened),
  })

  it('allows what the grants allow without asking any check', async () => {
    const c = checks(false, false, false)
    expect(await thumbnailMayTouch({ mayTouch: () => true }, c, home)(docs)).toBe(true)
    expect(c.blocks).not.toHaveBeenCalled()
  })

  it('never starts a check: an ungranted guarded folder with none under way is refused', async () => {
    const c = checks(false, false, true)
    expect(await thumbnailMayTouch({ mayTouch: () => false }, c, home)(docs)).toBe(false)
    expect(c.blocks).not.toHaveBeenCalled()
  })

  it('waits on a check under way for that root and follows its answer', async () => {
    const ask = (c: ReturnType<typeof checks>) => thumbnailMayTouch({ mayTouch: () => false }, c, home)(docs)
    const opened = checks(true, false, true)
    expect(await ask(opened)).toBe(true)
    expect(opened.blocks).toHaveBeenCalledWith('/Users/me/Documents')
    expect(await ask(checks(true, true, false))).toBe(false)
    expect(await ask(checks(true, false, false))).toBe(false)
  })
})

describe('serveLocalImage URLs', () => {

  it('is a 404 for any URL that is not a local image URL, even naming a real image, touching nothing', async () => {
    const path = join(root, 'a.png')
    writeFileSync(path, PNG)
    const href = encodeURIComponent(path)
    // The URL these variations start from is served.
    expect((await serve(`orbit-file://image/?href=${href}`)).status).toBe(200)
    for (const url of [
      `orbit-attachment://image/?href=${href}`,
      `https://image/?href=${href}`,
      `orbit-file://other/?href=${href}`,
      `orbit-file://image/x?href=${href}`,
      `orbit-file://image/?href=${href}#frag`,
      'orbit-file://image/',
      'orbit-file://image/?folder=%2Ftmp',
      `orbit-file://image/?href=${encodeURIComponent('https://x/a.png')}`,
      `orbit-file://image/?href=${encodeURIComponent('http://127.0.0.1/a.png')}`,
      `orbit-file://image/?href=${encodeURIComponent('file://evil.example/share/a.png')}`,
      'not a url',
    ]) {
      const d = deps()
      await expectNotFound(await serve(url, d))
      expect(d.lstat, url).not.toHaveBeenCalled()
    }
  })
})
