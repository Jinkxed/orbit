// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { geminiSource, geminiUploadLoader } from '../../../../src/main/outside/sources/gemini'
import { readThread } from '../../../../src/main/outside/thread/tail'
import { geminiRecordPath, readGeminiHistory } from '../../../../src/main/providers/gemini/transcript'

const REF = 'ea73606f-285f-4870-a512-a63f1c9d3aed'
let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbit-agy-source-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const source = () => geminiSource({ readHistory: (ref) => readGeminiHistory(ref, home), home })

const writeRecord = (): string => {
  const path = geminiRecordPath(REF, home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, readFileSync(join(__dirname, '../../../fixtures/gemini/full-write-and-run.jsonl')))
  return path
}

describe('geminiSource', () => {
  it('lists and watches nothing: outside Gemini sessions are not tracked', async () => {
    const s = source()
    expect(s.provider).toBe('gemini')
    expect(await s.list(0, {})).toEqual([])
    expect(s.folders()).toEqual([])
  })

  it("finds a session's record only once it exists, and never outside the brain folder", async () => {
    const s = source()
    expect(await s.recordPath(REF)).toBeNull()
    const path = writeRecord()
    expect(await s.recordPath(REF)).toBe(path)
    expect(await s.recordPath('../../etc')).toBeNull()
  })

  it("reads an Orbit-run session's thread and history from its record (what the thread view and a fork read)", async () => {
    const s = source()
    const path = writeRecord()
    const thread = await readThread(path, s.parseThread)
    expect(thread?.truncated).toBe(false)
    expect(thread?.items.map((i) => i.kind)).toEqual(['user', 'tools', 'assistant', 'user'])
    expect((await s.readHistory(REF))?.turns[0]).toMatchObject({ status: 'completed', assistantFinal: expect.stringContaining('orbit') })
  })

  it('opens in a terminal with agy --resume, never in an app', () => {
    expect(source().open({ nativeRef: REF, desktopSessionId: null })).toEqual({ url: null, resume: `agy --resume ${REF}` })
    expect(source().open({ nativeRef: 'a b', desktopSessionId: null }).resume).toBeNull()
  })

  it("shows an image prompt with the image agy saved in the session's upload folder", async () => {
    const png = readFileSync(join(__dirname, '../../../fixtures/gemini/uploaded-image.png'))
    const upload = join(home, 'brain', REF, '.user_uploaded', 'uploaded_media_1.png')
    mkdirSync(dirname(upload), { recursive: true })
    writeFileSync(upload, png)
    const path = geminiRecordPath(REF, home)
    mkdirSync(dirname(path), { recursive: true })
    const step = {
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-02T16:36:16Z',
      content: '<USER_REQUEST>\nWhat color?\n</USER_REQUEST>', media: [{ mime_type: 'image/png', uri: upload }],
    }
    writeFileSync(path, JSON.stringify(step) + '\n')
    const thread = await readThread(path, source().parseThread)
    expect(thread?.items).toEqual([expect.objectContaining({ kind: 'user', text: 'What color?', images: [`data:image/png;base64,${png.toString('base64')}`] })])
  })
})

describe('geminiUploadLoader', () => {
  const png = () => readFileSync(join(__dirname, '../../../fixtures/gemini/uploaded-image.png'))
  const put = (rel: string, body: Buffer | string = png()): string => {
    const file = join(home, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body)
    return file
  }

  it("loads an upload in a session's own upload folder as a data URL", () => {
    const file = put(`brain/${REF}/.user_uploaded/a.png`)
    expect(geminiUploadLoader(home)({ mediaType: 'image/png', uri: file }, REF)).toBe(`data:image/png;base64,${png().toString('base64')}`)
  })

  it('never reads a file outside a session upload folder, however the record names it', () => {
    const load = geminiUploadLoader(home)
    const elsewhere = put('elsewhere/a.png')
    expect(load({ mediaType: 'image/png', uri: elsewhere }, REF)).toBeNull()
    // In the brain folder but not an upload folder.
    expect(load({ mediaType: 'image/png', uri: put(`brain/${REF}/a.png`) }, REF)).toBeNull()
    // An upload folder nested deeper than a session's own.
    expect(load({ mediaType: 'image/png', uri: put(`brain/${REF}/x/.user_uploaded/a.png`) }, REF)).toBeNull()
    // A path that climbs out of the upload folder.
    expect(load({ mediaType: 'image/png', uri: join(home, 'brain', REF, '.user_uploaded', '..', '..', '..', 'elsewhere', 'a.png') }, REF)).toBeNull()
    // A link in the upload folder to a file outside it.
    const link = join(home, 'brain', REF, '.user_uploaded', 'link.png')
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(elsewhere, link)
    expect(load({ mediaType: 'image/png', uri: link }, REF)).toBeNull()
  })

  it("never reads another session's upload", () => {
    const other = '11111111-1111-4111-8111-111111111111'
    const file = put(`brain/${other}/.user_uploaded/a.png`)
    const load = geminiUploadLoader(home)
    expect(load({ mediaType: 'image/png', uri: file }, REF)).toBeNull()
    expect(load({ mediaType: 'image/png', uri: file }, other)).not.toBeNull()
  })

  it('never trusts a session folder that is a link elsewhere', () => {
    const outside = put('elsewhere/.user_uploaded/a.png')
    const other = '22222222-2222-4222-8222-222222222222'
    mkdirSync(join(home, 'brain'), { recursive: true })
    symlinkSync(dirname(dirname(outside)), join(home, 'brain', other))
    expect(geminiUploadLoader(home)({ mediaType: 'image/png', uri: join(home, 'brain', other, '.user_uploaded', 'a.png') }, other)).toBeNull()
  })

  it('reads nothing for an image larger than the room left, and does not remember it as missing', () => {
    const file = put(`brain/${REF}/.user_uploaded/a.png`)
    const load = geminiUploadLoader(home)
    expect(load({ mediaType: 'image/png', uri: file }, REF, 10)).toBeNull()
    expect(load({ mediaType: 'image/png', uri: file }, REF)).toBe(`data:image/png;base64,${png().toString('base64')}`)
  })

  it('keeps a loaded image, and drops the oldest once more than it holds are loaded', () => {
    const load = geminiUploadLoader(home)
    const files = Array.from({ length: 257 }, (_, i) => put(`brain/${REF}/.user_uploaded/${i}.png`))
    const url = load({ mediaType: 'image/png', uri: files[0]! }, REF)
    expect(url).not.toBeNull()
    rmSync(files[0]!)
    // Kept: the file is not read again.
    expect(load({ mediaType: 'image/png', uri: files[0]! }, REF)).toBe(url)
    for (const f of files.slice(1)) load({ mediaType: 'image/png', uri: f }, REF)
    // The 257th pushed the first out: it is read again, and is gone.
    expect(load({ mediaType: 'image/png', uri: files[0]! }, REF)).toBeNull()
    expect(load({ mediaType: 'image/png', uri: files[256]! }, REF)).not.toBeNull()
  })

  it('skips a file of a type the thread does not show, one over the size limit, and one that is gone', () => {
    const load = geminiUploadLoader(home)
    expect(load({ mediaType: 'application/pdf', uri: put(`brain/${REF}/.user_uploaded/a.pdf`) }, REF)).toBeNull()
    const big = put(`brain/${REF}/.user_uploaded/big.png`, Buffer.alloc(5 * 1024 * 1024 + 1))
    expect(load({ mediaType: 'image/png', uri: big }, REF)).toBeNull()
    expect(load({ mediaType: 'image/png', uri: join(home, 'brain', REF, '.user_uploaded', 'gone.png') }, REF)).toBeNull()
  })
})
