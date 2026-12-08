// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acceptMessage, loadAttachments, requestedAttachment, saveAttachments, savedId, sendOrDiscard, serveAttachment } from '../../src/main/attachments'
import { EMPTY_MESSAGE, fileLine, parseFileLines, savedIdsIn, UNREADABLE_FILE } from '../../src/shared/attachments'
import { attachmentsDir } from '../../src/main/paths'

/** When set, writing the image with this extension fails, the others go through. */
const failing = vi.hoisted(() => ({ ext: null as string | null }))
vi.mock('../../src/main/fsAtomic', async (original) => {
  const real = await original<typeof import('../../src/main/fsAtomic')>()
  return {
    ...real,
    writeFileAtomic: async (path: string, data: string | Uint8Array, mode: number) => {
      if (failing.ext && path.endsWith(`.${failing.ext}`)) throw new Error('disk full')
      return real.writeFileAtomic(path, data, mode)
    },
  }
})

let root: string
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64')
const SAVED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg)$/

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-attach-'))
  process.env['ORBIT_HOME'] = root
})
afterEach(() => {
  failing.ext = null
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('savedId and savedIdsIn', () => {
  const ID = '0a1b2c3d-0000-4000-8000-00000000abcd'

  it('reads the id of every file saveAttachments writes, with or without an extension, and of nothing else', async () => {
    const stored = await saveAttachments([
      { mediaType: 'image/png', data: PNG },
      { mediaType: 'text/csv', name: 'Q3 numbers.CSV', data: PNG },
      { mediaType: 'application/octet-stream', name: 'Makefile', data: PNG },
    ])
    const names = stored.map((s) => s.path.slice(attachmentsDir().length + 1))
    expect(stored.map((s) => savedId(s.path))).toEqual(names.map((n) => n.slice(0, 36)))
    expect(names.map((n) => n.slice(36))).toEqual(['.png', '.csv', ''])
    for (const other of ['notes.txt', `${ID}.tar.gz`, `.${ID}.png.${ID}.tmp`, `${ID.toUpperCase()}.png`, `x${ID}.png`]) expect(savedId(other)).toBeNull()
  })

  it('finds the saved files a text names by path, under this data root or any other, and no bare name', () => {
    const here = `${attachmentsDir()}/${ID}.png`
    const elsewhere = '/Users/someone/Documents/orbit/attachments/11111111-0000-4000-8000-000000000000'
    const text = JSON.stringify({ text: `${fileLine({ path: here, name: 'a "quoted" name.png' })}\nAttached image: ${elsewhere}`, images: [{ path: here }] })
    expect(savedIdsIn(text)).toEqual([ID, '11111111-0000-4000-8000-000000000000', ID])
    expect(savedIdsIn(`the file ${ID}.png, or /tmp/other/${ID}.png`)).toEqual([])
    // Beside a real path, a bare name is still not one.
    expect(savedIdsIn(`${here} and 22222222-0000-4000-8000-000000000000.png`)).toEqual([ID])
  })
})

describe('saveAttachments', () => {
  it("saves each image's bytes under the attachments folder as an owner-only file named by a uuid and its type", async () => {
    const stored = await saveAttachments([
      { mediaType: 'image/png', data: PNG },
      { mediaType: 'image/jpeg', data: JPG },
    ])
    expect(stored.map((s) => s.mediaType)).toEqual(['image/png', 'image/jpeg'])
    expect(stored.map((s) => s.path.startsWith(`${join(root, 'attachments')}/`))).toEqual([true, true])
    expect(stored[0]!.path.endsWith('.png') && stored[1]!.path.endsWith('.jpg')).toBe(true)
    expect(readFileSync(stored[0]!.path).toString('base64')).toBe(PNG)
    expect(readFileSync(stored[1]!.path).toString('base64')).toBe(JPG)
    for (const s of stored) expect(statSync(s.path).mode & 0o777).toBe(0o600)
    expect(statSync(attachmentsDir()).mode & 0o777).toBe(0o700)
    // Only the two images: no temp file is left behind.
    expect(readdirSync(attachmentsDir()).sort()).toEqual(stored.map((s) => s.path.slice(attachmentsDir().length + 1)).sort())
    expect(readdirSync(attachmentsDir()).every((n) => SAVED.test(n))).toBe(true)
  })

  it('saves nothing for no images, and rejects with why when the folder cannot be written', async () => {
    expect(await saveAttachments([])).toEqual([])
    writeFileSync(join(root, 'attachments'), 'a file where the folder goes')
    await expect(saveAttachments([{ mediaType: 'image/png', data: PNG }])).rejects.toThrow('An attached file could not be saved')
  })

  it('leaves none behind when one of several cannot be written', async () => {
    failing.ext = 'jpg'
    await expect(
      saveAttachments([
        { mediaType: 'image/png', data: PNG },
        { mediaType: 'image/jpeg', data: JPG },
      ]),
    ).rejects.toThrow('An attached file could not be saved: disk full')
    expect(readdirSync(attachmentsDir())).toEqual([])
  })
})

describe('loadAttachments', () => {
  it('reads saved images back as base64, and rejects with why when one is gone', async () => {
    const stored = await saveAttachments([{ mediaType: 'image/png', data: PNG }])
    expect(await loadAttachments(stored)).toEqual([{ mediaType: 'image/png', data: PNG }])
    rmSync(stored[0]!.path)
    await expect(loadAttachments(stored)).rejects.toThrow('An attached file could not be read')
  })

  it('saves a PDF as a .pdf named by a uuid, keeps its name on the record, and reads it back with that name', async () => {
    const PDF = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64')
    const [stored] = await saveAttachments([{ mediaType: 'application/pdf', data: PDF, name: 'Q3 report.pdf' }])
    expect(stored).toMatchObject({ mediaType: 'application/pdf', name: 'Q3 report.pdf' })
    expect(stored!.path).toMatch(/\/attachments\/[0-9a-f-]{36}\.pdf$/)
    expect(readFileSync(stored!.path).toString('base64')).toBe(PDF)
    expect(statSync(stored!.path).mode & 0o777).toBe(0o600)
    expect(await loadAttachments([stored!])).toEqual([{ mediaType: 'application/pdf', data: PDF, name: 'Q3 report.pdf' }])
    // The line a text-only agent gets for it is read back as that PDF, so a saved path is what the reader expects.
    expect(parseFileLines(`Read this\n\n${fileLine(stored as { mediaType: string; path: string; name: string })}`, 'end')).toEqual({ text: 'Read this', files: ['Q3 report.pdf'] })
    // The scheme serves only saved images: a saved PDF is not loaded through it.
    expect(requestedAttachment(`orbit-attachment://image/${stored!.path.slice(stored!.path.lastIndexOf('/') + 1)}`)).toBeNull()
  })

  it('saves any other file under a uuid with the extension its name has (or none), keeps its name, and reads it back by line', async () => {
    const CSV = Buffer.from('a,b\n1,2\n').toString('base64')
    const MAKE = Buffer.from('all:\n\techo hi\n').toString('base64')
    const [csv, make] = await saveAttachments([
      { mediaType: 'text/csv', data: CSV, name: 'Q3 Model.CSV' },
      { mediaType: 'application/octet-stream', data: MAKE, name: 'Makefile' },
    ])
    expect(csv).toMatchObject({ mediaType: 'text/csv', name: 'Q3 Model.CSV' })
    expect(csv!.path).toMatch(/\/attachments\/[0-9a-f-]{36}\.csv$/)
    expect(make!.path).toMatch(/\/attachments\/[0-9a-f-]{36}$/)
    expect(readFileSync(csv!.path).toString('base64')).toBe(CSV)
    expect(readFileSync(make!.path).toString('base64')).toBe(MAKE)
    expect(statSync(make!.path).mode & 0o777).toBe(0o600)
    const lines = [csv, make].map((f) => fileLine(f as { mediaType: string; path: string; name: string })).join('\n')
    expect(parseFileLines(`${lines}\n\nCompare`, 'start')).toEqual({ text: 'Compare', files: ['Q3 Model.CSV', 'Makefile'] })
    // Neither is served as an image.
    for (const f of [csv!, make!]) expect(requestedAttachment(`orbit-attachment://image/${f.path.slice(f.path.lastIndexOf('/') + 1)}`)).toBeNull()
  })
})

describe('requestedAttachment', () => {
  const NAME = '0b0c9a1e-4d6b-4b8a-9f00-000000000000'

  it('names a saved image by the file name the URL carries, with the type its extension names', () => {
    expect(requestedAttachment(`orbit-attachment://image/${NAME}.png`)).toEqual({ name: `${NAME}.png`, mediaType: 'image/png' })
    expect(requestedAttachment(`orbit-attachment://image/${NAME}.jpg`)).toEqual({ name: `${NAME}.jpg`, mediaType: 'image/jpeg' })
    expect(requestedAttachment(`orbit-attachment://image/${NAME}.gif`)).toEqual({ name: `${NAME}.gif`, mediaType: 'image/gif' })
    expect(requestedAttachment(`orbit-attachment://image/${NAME}.webp`)).toEqual({ name: `${NAME}.webp`, mediaType: 'image/webp' })
  })

  it('names nothing for another scheme or host, a query or fragment, a path, or a name saveAttachments never gives', () => {
    for (const url of [
      `file:///attachments/${NAME}.png`,
      `orbit-attachment://other/${NAME}.png`,
      `orbit-attachment://image/${NAME}.png?x=1`,
      `orbit-attachment://image/${NAME}.png#x`,
      `orbit-attachment://image/sub/${NAME}.png`,
      `orbit-attachment://image/..%2F${NAME}.png`,
      `orbit-attachment://image/${NAME}.svg`,
      `orbit-attachment://image/${NAME}.PNG`,
      'orbit-attachment://image/notes.png',
      'orbit-attachment://image/',
      'not a url',
    ]) {
      expect(requestedAttachment(url)).toBeNull()
    }
  })
})

describe('serveAttachment', () => {
  const get = (name: string) => serveAttachment(new Request(`orbit-attachment://image/${name}`))
  const nameOf = (path: string) => path.slice(attachmentsDir().length + 1)

  it('serves a saved image as its bytes with its type', async () => {
    const [png, jpg] = await saveAttachments([
      { mediaType: 'image/png', data: PNG },
      { mediaType: 'image/jpeg', data: JPG },
    ])
    const res = await get(nameOf(png!.path))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('image/png')
    expect(Buffer.from(await res.arrayBuffer()).toString('base64')).toBe(PNG)
    const second = await get(nameOf(jpg!.path))
    expect(second.headers.get('Content-Type')).toBe('image/jpeg')
    expect(Buffer.from(await second.arrayBuffer()).toString('base64')).toBe(JPG)
  })

  it('is a 404 for anything outside the folder, through a symlink, not named as a saved image, missing, or unreadable', async () => {
    const [saved] = await saveAttachments([{ mediaType: 'image/png', data: PNG }])
    const outside = join(root, 'secret.png')
    writeFileSync(outside, Buffer.from(PNG, 'base64'))
    const status = async (name: string) => (await get(name)).status
    // Missing, or a URL that names no saved image.
    expect(await status('0b0c9a1e-4d6b-4b8a-9f00-000000000000.png')).toBe(404)
    expect((await serveAttachment(new Request('orbit-attachment://image/..%2Fsecret.png'))).status).toBe(404)
    // A file in the folder not named as saveAttachments names one.
    writeFileSync(join(attachmentsDir(), 'notes.png'), Buffer.from(PNG, 'base64'))
    expect(await status('notes.png')).toBe(404)
    // A symlink inside the folder, named like a saved image, that points outside it.
    symlinkSync(outside, join(attachmentsDir(), '11111111-2222-4333-8444-555555555555.png'))
    expect(await status('11111111-2222-4333-8444-555555555555.png')).toBe(404)
    // A folder in it named like a saved image.
    mkdirSync(join(attachmentsDir(), '22222222-2222-4333-8444-555555555555.png'))
    expect(await status('22222222-2222-4333-8444-555555555555.png')).toBe(404)
    // A file it cannot read.
    chmodSync(saved!.path, 0o000)
    expect(await status(nameOf(saved!.path))).toBe(404)
  })

  it('is a 404 before any image was saved: there is no folder yet', async () => {
    expect((await get('0b0c9a1e-4d6b-4b8a-9f00-000000000000.png')).status).toBe(404)
  })
})

describe('acceptMessage', () => {
  it('checks the message, then saves its images', async () => {
    const message = await acceptMessage('Look', [{ mediaType: 'image/png', data: PNG }])
    expect(message.text).toBe('Look')
    expect(message.images).toEqual([{ path: expect.stringMatching(new RegExp(`^${attachmentsDir()}/`)), mediaType: 'image/png' }])
    expect(readFileSync(message.images[0]!.path).toString('base64')).toBe(PNG)
    expect(await acceptMessage('Text only', undefined)).toEqual({ text: 'Text only', images: [] })
  })

  it('refuses an empty message or a file without a media type having saved nothing', async () => {
    await expect(acceptMessage('  ', [])).rejects.toThrow(EMPTY_MESSAGE)
    await expect(acceptMessage('Look', [{ mediaType: 'image/png', data: PNG }, { mediaType: 'image', data: PNG }])).rejects.toThrow(UNREADABLE_FILE)
    expect(existsSync(attachmentsDir())).toBe(false)
  })
})

describe('sendOrDiscard', () => {
  it('keeps the images of a send that went, and of one refused after it was recorded', async () => {
    const message = await acceptMessage('Look', [{ mediaType: 'image/png', data: PNG }])
    expect(await sendOrDiscard(message, async () => 'sent')).toBe('sent')
    expect(existsSync(message.images[0]!.path)).toBe(true)
    const recorded = new Error('after the record')
    await expect(sendOrDiscard(message, async () => Promise.reject(recorded), (err) => err === recorded)).rejects.toBe(recorded)
    expect(existsSync(message.images[0]!.path)).toBe(true)
  })

  it('removes the images of a send refused before anything recorded it, and the refusal stands', async () => {
    const message = await acceptMessage('', [
      { mediaType: 'image/png', data: PNG },
      { mediaType: 'image/jpeg', data: JPG },
    ])
    // One already gone is fine.
    rmSync(message.images[1]!.path)
    await expect(sendOrDiscard(message, async () => Promise.reject(new Error('Unknown session s1')))).rejects.toThrow('Unknown session s1')
    expect(readdirSync(attachmentsDir())).toEqual([])
  })
})
