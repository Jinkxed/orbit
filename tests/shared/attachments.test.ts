import { describe, expect, it } from 'vitest'
import {
  attachmentUrl,
  base64Bytes,
  EMPTY_MESSAGE,
  FILES_TOO_LARGE,
  IMAGE_TOO_LARGE,
  attachmentExtension,
  MAX_IMAGE_BYTES,
  MAX_ATTACHMENTS,
  MAX_PDF_BYTES,
  NOT_A_PDF,
  parseAttachments,
  parseMessage,
  parsePdfLines,
  PDF_FALLBACK_NAME,
  PDF_TOO_LARGE,
  pdfLine,
  TOO_MANY_FILES,
  UNSUPPORTED_FILE,
} from '../../src/shared/attachments'
import { holdReply } from '../../src/shared/thread'
import { msg } from '../main/helpers'

const png = { mediaType: 'image/png', data: 'iVBORw0KGgo=' }
const pdf = { mediaType: 'application/pdf', data: 'JVBERi0xLjQK' }
const MB = 1024 * 1024
/** A PDF's base64 of exactly `bytes` bytes: the signature, then zeros. */
const pdfOf = (bytes: number) => Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(bytes - 5)]).toString('base64')

describe('parseAttachments', () => {
  it('reads absent as none and keeps only the type and bytes of each valid image', () => {
    expect(parseAttachments(undefined)).toEqual([])
    expect(parseAttachments(null)).toEqual([])
    expect(parseAttachments([])).toEqual([])
    expect(parseAttachments([{ ...png, name: 'shot.png', extra: 1 }, { mediaType: 'image/webp', data: 'UklGRg==' }])).toEqual([
      png,
      { mediaType: 'image/webp', data: 'UklGRg==' },
    ])
  })

  it('refuses anything but a list of known image types with base64 data', () => {
    expect(() => parseAttachments('a.png')).toThrow('Attachments must be a list')
    expect(() => parseAttachments({ 0: png })).toThrow('Attachments must be a list')
    for (const bad of [null, 'x', { data: png.data }, { ...png, mediaType: 'image/svg+xml' }, { ...png, mediaType: 'text/plain' }]) {
      expect(() => parseAttachments([bad])).toThrow(UNSUPPORTED_FILE)
    }
    for (const data of [undefined, 7, '', 'not base64!', 'data:image/png;base64,iVBORw0KGgo=', 'iVBOR w0K']) {
      expect(() => parseAttachments([{ ...png, data }])).toThrow('An attached file could not be read')
    }
  })

  it(`takes at most ${MAX_ATTACHMENTS} images, each at most 5 MB decoded`, () => {
    expect(parseAttachments(Array.from({ length: MAX_ATTACHMENTS }, () => png))).toHaveLength(MAX_ATTACHMENTS)
    expect(() => parseAttachments(Array.from({ length: MAX_ATTACHMENTS + 1 }, () => png))).toThrow(TOO_MANY_FILES)
    // Exactly the limit decoded passes; one byte more does not.
    const exact = Buffer.alloc(MAX_IMAGE_BYTES).toString('base64')
    expect(base64Bytes(exact)).toBe(MAX_IMAGE_BYTES)
    expect(parseAttachments([{ ...png, data: exact }])).toHaveLength(1)
    const over = Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64')
    expect(() => parseAttachments([{ ...png, data: over }])).toThrow(IMAGE_TOO_LARGE)
  })

  it('names each type its file extension', () => {
    expect([attachmentExtension('image/png'), attachmentExtension('image/jpeg'), attachmentExtension('image/gif'), attachmentExtension('image/webp')]).toEqual(['png', 'jpg', 'gif', 'webp'])
    expect(attachmentExtension('application/pdf')).toBe('pdf')
  })

  it('takes a PDF with its file name cleaned, and keeps no name on an image', () => {
    expect(parseAttachments([{ ...pdf, name: 'Q3 report.pdf' }, { ...png, name: 'shot.png' }])).toEqual([{ ...pdf, name: 'Q3 report.pdf' }, png])
    // Only the last path segment (either slash), without control characters; an unusable or missing name falls back.
    const nameOf = (name: unknown) => (parseAttachments([{ ...pdf, name }])[0] as { name: string }).name
    expect(nameOf('/Users/c/Desktop/a\nb.pdf')).toBe('ab.pdf')
    expect(nameOf('C:\\Users\\c\\q3.pdf')).toBe('q3.pdf')
    for (const bad of ['  ', undefined, 7]) expect(nameOf(bad)).toBe(PDF_FALLBACK_NAME)
    // At most 255 characters, counted whole: a long name of emoji is not cut inside one.
    expect(nameOf('x'.repeat(300))).toHaveLength(255)
    expect(Array.from(nameOf('\u{1F4C4}'.repeat(300)))).toEqual(Array(255).fill('\u{1F4C4}'))
  })

  it('takes a PDF up to 10 MB decoded, larger than any image may be', () => {
    expect(parseAttachments([{ ...pdf, data: pdfOf(MAX_PDF_BYTES) }])).toHaveLength(1)
    expect(() => parseAttachments([{ ...pdf, data: pdfOf(MAX_PDF_BYTES + 1) }])).toThrow(PDF_TOO_LARGE)
    expect(PDF_TOO_LARGE).toBe('PDFs over 10 MB cannot be attached')
    // The image limit still holds for images, even though a PDF of that size passes.
    expect(parseAttachments([{ ...pdf, data: pdfOf(6 * MB) }])).toHaveLength(1)
    expect(() => parseAttachments([{ ...png, data: Buffer.alloc(6 * MB).toString('base64') }])).toThrow(IMAGE_TOO_LARGE)
  })

  it('takes at most 10 MB of files in one message, all of them together', () => {
    const fourMbImage = { ...png, data: Buffer.alloc(4 * MB).toString('base64') }
    expect(parseAttachments([fourMbImage, { ...pdf, data: pdfOf(6 * MB) }])).toHaveLength(2)
    // One byte past the budget, though each file is within its own limit.
    expect(() => parseAttachments([fourMbImage, { ...pdf, data: pdfOf(6 * MB + 1) }])).toThrow(FILES_TOO_LARGE)
    expect(() => parseAttachments([{ ...pdf, data: pdfOf(6 * MB) }, { ...pdf, data: pdfOf(6 * MB) }])).toThrow(FILES_TOO_LARGE)
    expect(FILES_TOO_LARGE).toBe('At most 10 MB of files per message')
  })

  it('refuses a file sent as a PDF that does not start as one', () => {
    for (const bytes of ['hello', '<html>', '%PD', 'PDF-1.4']) {
      expect(() => parseAttachments([{ ...pdf, data: Buffer.from(bytes).toString('base64') }])).toThrow(NOT_A_PDF)
    }
    expect(parseAttachments([{ ...pdf, data: Buffer.from('%PDF-').toString('base64') }])).toHaveLength(1)
  })
})

describe('pdfLine and parsePdfLines', () => {
  const a = { path: '/Users/c/Library/Application Support/Orbit/Data/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf', name: 'Q3 "final" report.pdf' }
  const b = { path: '/o/attachments/1b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf', name: 'notes.pdf' }

  it('reads back the block of PDF lines at the start of a message (Codex) or its end (an inbox reply)', () => {
    expect(pdfLine(a)).toBe(`Attached PDF "Q3 \\"final\\" report.pdf": ${a.path}`)
    expect(pdfLine(b)).toBe(`Attached PDF "notes.pdf": ${b.path}`)
    const files = ['Q3 "final" report.pdf', 'notes.pdf']
    expect(parsePdfLines(`${pdfLine(a)}\n${pdfLine(b)}\n\nWhat changed since Q2?`, 'start')).toEqual({ text: 'What changed since Q2?', files })
    expect(parsePdfLines(`What changed since Q2?\n\n${pdfLine(a)}\n${pdfLine(b)}`, 'end')).toEqual({ text: 'What changed since Q2?', files })
    expect(parsePdfLines(pdfLine(a), 'start')).toEqual({ text: '', files: [files[0]] })
    expect(parsePdfLines(pdfLine(a), 'end')).toEqual({ text: '', files: [files[0]] })
  })

  it("leaves a PDF line anywhere else in the message as Chad's text", () => {
    // Quoted in the middle, or at the other end from where Orbit puts its block.
    const quoted = `Look at this log:\n${pdfLine(a)}\nwhy did it fail?`
    expect(parsePdfLines(quoted, 'start')).toEqual({ text: quoted, files: [] })
    expect(parsePdfLines(quoted, 'end')).toEqual({ text: quoted, files: [] })
    expect(parsePdfLines(`Hi\n${pdfLine(a)}`, 'start')).toEqual({ text: `Hi\n${pdfLine(a)}`, files: [] })
    expect(parsePdfLines(`${pdfLine(a)}\nHi`, 'end')).toEqual({ text: `${pdfLine(a)}\nHi`, files: [] })
  })

  it('leaves text alone that only looks like a PDF line', () => {
    // Only a saved attachment's path counts, and a name JSON cannot read stays text rather than failing the read.
    const bad = [
      'Attached PDF "a.pdf": /tmp/a.pdf',
      'Attached PDF "a.pdf": /x/attachments/notes.pdf',
      'Attached PDF "a.pdf": relative/a.pdf',
      'Attached PDF a.pdf: /x/a.pdf',
      'see Attached PDF "a.pdf": /x/a.pdf',
      'Attached PDF "a.pdf": /x/a.txt',
      `Attached PDF "a\\x.pdf": ${b.path}`,
      '  hello  ',
    ]
    for (const text of bad) {
      expect(parsePdfLines(text, 'start')).toEqual({ text, files: [] })
      expect(parsePdfLines(text, 'end')).toEqual({ text, files: [] })
    }
  })
})

describe('parseMessage', () => {
  it('takes text, images, or both, and refuses a message with neither', () => {
    expect(parseMessage('Look', undefined)).toEqual({ text: 'Look', images: [] })
    expect(parseMessage('', [png])).toEqual({ text: '', images: [png] })
    expect(parseMessage('  ', [png])).toEqual({ text: '  ', images: [png] })
    for (const [text, images] of [['', undefined], ['  \n', []], [undefined, [png]], [7, undefined]] as const) {
      expect(() => parseMessage(text, images)).toThrow(EMPTY_MESSAGE)
    }
    expect(() => parseMessage('Look', [{ ...png, mediaType: 'image/tiff' }])).toThrow(UNSUPPORTED_FILE)
  })
})

describe('attachmentUrl', () => {
  it("names a saved image by its file name alone under the scheme's one host", () => {
    expect(attachmentUrl('/Users/c/Orbit/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.png')).toBe(
      'orbit-attachment://image/0b0c9a1e-4d6b-4b8a-9f00-000000000000.png',
    )
    // Anything a file name would not hold is escaped, for main to refuse.
    expect(attachmentUrl('/x/a b?.png')).toBe('orbit-attachment://image/a%20b%3F.png')
  })
})

describe('holdReply', () => {
  const a = { path: '/o/attachments/a.png', mediaType: 'image/png' as const }
  const b = { path: '/o/attachments/b.jpg', mediaType: 'image/jpeg' as const }

  it('holds a first reply as it is, with its images', () => {
    expect(holdReply(null, { text: 'First', images: [a] })).toEqual({ text: 'First', images: [a], shells: [], error: null })
    expect(holdReply(undefined, msg('First'))).toEqual({ text: 'First', images: [], shells: [], error: null })
  })

  it('joins a second message on: the texts by a blank line, the images one after the other', () => {
    expect(holdReply({ text: 'First', images: [a] }, { text: 'Second', images: [b] })).toEqual({ text: 'First\n\nSecond', images: [a, b], shells: [], error: null })
    expect(holdReply(msg('First'), msg('Second'))).toEqual({ text: 'First\n\nSecond', images: [], shells: [], error: null })
  })

  it('an image-only message adds no blank line to the text', () => {
    expect(holdReply(msg('First'), { text: '', images: [b] })).toEqual({ text: 'First', images: [b], shells: [], error: null })
    expect(holdReply({ text: '', images: [a] }, msg('Then this'))).toEqual({ text: 'Then this', images: [a], shells: [], error: null })
    expect(holdReply({ text: '', images: [a] }, { text: '', images: [b] })).toEqual({ text: '', images: [a, b], shells: [], error: null })
  })

  it('keeps the shell commands each message carries, in order, apart from the text', () => {
    const cmd = (id: string) => ({ id, command: id, stdout: '', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false })
    expect(holdReply({ ...msg('First'), shells: [cmd('ls')] }, { ...msg('Second'), shells: [cmd('pwd')] })).toEqual({
      text: 'First\n\nSecond',
      images: [],
      shells: [cmd('ls'), cmd('pwd')],
      error: null,
    })
  })
})
