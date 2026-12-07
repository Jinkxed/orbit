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
  FILE_FALLBACK_NAME,
  FILE_TOO_LARGE,
  fileLine,
  fileNames,
  kindOf,
  MAX_FILE_BYTES,
  mentioned,
  withCommand,
  NOT_A_PDF,
  parseAttachments,
  parseMessage,
  parseFileLines,
  PDF_FALLBACK_NAME,
  TOO_MANY_FILES,
  UNREADABLE_FILE,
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

  it('refuses anything but a list of files, each with a media type and base64 data', () => {
    expect(() => parseAttachments('a.png')).toThrow('Attachments must be a list')
    expect(() => parseAttachments({ 0: png })).toThrow('Attachments must be a list')
    for (const bad of [null, 'x', { data: png.data }, { ...png, mediaType: '' }, { ...png, mediaType: 'png' }, { ...png, mediaType: 'text/plain; charset=utf-8' }, { ...png, mediaType: 7 }]) {
      expect(() => parseAttachments([bad])).toThrow(UNREADABLE_FILE)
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

  it('names an image by its type, a PDF as pdf, and any other file by its own extension', () => {
    const ext = (mediaType: string) => attachmentExtension({ mediaType } as { mediaType: 'image/png' })
    expect(['image/png', 'image/jpeg', 'image/gif', 'image/webp'].map(ext)).toEqual(['png', 'jpg', 'gif', 'webp'])
    expect(attachmentExtension({ mediaType: 'application/pdf', name: 'scan' })).toBe('pdf')
    const named = (name: string) => attachmentExtension({ mediaType: 'application/octet-stream', name })
    expect(named('Q3 model.XLSX')).toBe('xlsx')
    expect(named('notes.tar.gz')).toBe('gz')
    // No extension, or one that is not plain letters and digits within 16, keeps none.
    for (const name of ['Makefile', 'a.', 'b.tx t', 'c.verylongextension12', 'd.ü']) expect(named(name)).toBe('')
    expect(named('.env')).toBe('env')
  })

  it('takes an empty file (no bytes, empty base64), but no empty image, PDF or bare padding', () => {
    expect(parseAttachments([{ mediaType: 'application/octet-stream', data: '', name: '.env' }])).toEqual([{ mediaType: 'application/octet-stream', data: '', name: '.env' }])
    expect(() => parseAttachments([{ ...png, data: '' }])).toThrow(UNREADABLE_FILE)
    expect(() => parseAttachments([{ ...pdf, data: '', name: 'a.pdf' }])).toThrow(NOT_A_PDF)
    expect(() => parseAttachments([{ mediaType: 'text/plain', data: '==', name: 'a.txt' }])).toThrow(UNREADABLE_FILE)
  })

  it('takes any other file with its type and its name, falling back when the name is unusable', () => {
    const csv = { mediaType: 'text/csv', data: Buffer.from('a,b\n1,2\n').toString('base64') }
    const heic = { mediaType: 'image/heic', data: 'AAAA' }
    expect(parseAttachments([{ ...csv, name: '/tmp/q3.csv' }, { ...heic, name: 'IMG_1.HEIC' }])).toEqual([
      { ...csv, name: 'q3.csv' },
      { ...heic, name: 'IMG_1.HEIC' },
    ])
    expect((parseAttachments([{ ...csv, name: '  ' }])[0] as { name: string }).name).toBe(FILE_FALLBACK_NAME)
    // Any file but a PDF is taken as it is: only a PDF must start as one.
    expect(parseAttachments([{ mediaType: 'application/zip', data: Buffer.from('hello').toString('base64'), name: 'a.zip' }])).toHaveLength(1)
    // Its own limit is the PDF's, past an image's.
    expect(parseAttachments([{ ...csv, name: 'big.csv', data: Buffer.alloc(MAX_FILE_BYTES).toString('base64') }])).toHaveLength(1)
    expect(() => parseAttachments([{ ...csv, name: 'big.csv', data: Buffer.alloc(MAX_FILE_BYTES + 1).toString('base64') }])).toThrow(FILE_TOO_LARGE)
  })

  it('reads a picked file as an inline image or a named file, and sends a type the system did not give as unknown', () => {
    expect(kindOf({ type: 'image/png', name: 'shot.png' })).toEqual({ mediaType: 'image/png' })
    expect(kindOf({ type: 'image/svg+xml', name: 'logo.svg' })).toEqual({ mediaType: 'image/svg+xml', name: 'logo.svg' })
    expect(kindOf({ type: 'application/pdf', name: '' })).toEqual({ mediaType: 'application/pdf', name: PDF_FALLBACK_NAME })
    expect(kindOf({ type: '', name: 'Makefile' })).toEqual({ mediaType: 'application/octet-stream', name: 'Makefile' })
    expect(kindOf({ type: 'text/plain; charset=utf-8', name: 'a.txt' })).toEqual({ mediaType: 'application/octet-stream', name: 'a.txt' })
    expect(fileNames([{ mediaType: 'image/png' }, { mediaType: 'text/csv', name: 'a.csv' }, { mediaType: 'application/pdf', name: 'b.pdf' }])).toEqual(['a.csv', 'b.pdf'])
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
    expect(parseAttachments([{ ...pdf, data: pdfOf(MAX_FILE_BYTES) }])).toHaveLength(1)
    expect(() => parseAttachments([{ ...pdf, data: pdfOf(MAX_FILE_BYTES + 1) }])).toThrow(FILE_TOO_LARGE)
    expect(FILE_TOO_LARGE).toBe('Files over 10 MB cannot be attached')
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

describe('fileLine and parseFileLines', () => {
  const a = { mediaType: 'application/pdf', path: '/Users/c/Library/Application Support/Orbit/Data/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf', name: 'Q3 "final" report.pdf' }
  const b = { mediaType: 'application/pdf', path: '/o/attachments/1b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf', name: 'notes.pdf' }
  const csv = { mediaType: 'text/csv', path: '/o/attachments/2b0c9a1e-4d6b-4b8a-9f00-000000000000.csv', name: 'q3.csv' }
  const bare = { mediaType: 'application/octet-stream', path: '/o/attachments/3b0c9a1e-4d6b-4b8a-9f00-000000000000', name: 'Makefile' }

  it('reads back the block of file lines at the start of a message (Codex) or its end (an inbox reply)', () => {
    expect(fileLine(a)).toBe(`Attached file "Q3 \\"final\\" report.pdf": ${a.path}`)
    expect(fileLine(b)).toBe(`Attached file "notes.pdf": ${b.path}`)
    const files = ['Q3 "final" report.pdf', 'notes.pdf']
    expect(parseFileLines(`${fileLine(a)}\n${fileLine(b)}\n\nWhat changed since Q2?`, 'start')).toEqual({ text: 'What changed since Q2?', files })
    expect(parseFileLines(`What changed since Q2?\n\n${fileLine(a)}\n${fileLine(b)}`, 'end')).toEqual({ text: 'What changed since Q2?', files })
    expect(parseFileLines(fileLine(a), 'start')).toEqual({ text: '', files: [files[0]] })
    expect(parseFileLines(fileLine(a), 'end')).toEqual({ text: '', files: [files[0]] })
  })

  it('writes any file the same way, with an extension or none, and reads old PDF lines and file lines back as one block', () => {
    expect(fileLine(csv)).toBe(`Attached file "q3.csv": ${csv.path}`)
    expect(fileLine(bare)).toBe(`Attached file "Makefile": ${bare.path}`)
    // A line Orbit wrote for a PDF before any file could be attached still reads.
    const oldPdf = `Attached PDF "Q3 \\"final\\" report.pdf": ${a.path}`
    const block = [oldPdf, fileLine(csv), fileLine(bare)].join('\n')
    const names = ['Q3 "final" report.pdf', 'q3.csv', 'Makefile']
    expect(parseFileLines(`${block}\n\nCompare these`, 'start')).toEqual({ text: 'Compare these', files: names })
    expect(parseFileLines(`Compare these\n\n${block}`, 'end')).toEqual({ text: 'Compare these', files: names })
    // An unusable name falls back to one name, whichever way the line starts.
    expect(parseFileLines(`Attached file "  ": ${csv.path}`, 'start').files).toEqual([FILE_FALLBACK_NAME])
    expect(parseFileLines(`Attached PDF "  ": ${a.path}`, 'start').files).toEqual([FILE_FALLBACK_NAME])
  })

  it('skips the split for text whose first (start) or last (end) line does not begin as a file line', () => {
    // The phrase mid-text is Chad's, wherever the block would be looked for.
    const mid = `My notes say:\nAttached file "x.csv": ${csv.path}\nand more`
    expect(parseFileLines(mid, 'start')).toEqual({ text: mid, files: [] })
    expect(parseFileLines(mid, 'end')).toEqual({ text: mid, files: [] })
    // A single line is both its first and last line.
    expect(parseFileLines(fileLine(csv), 'end')).toEqual({ text: '', files: ['q3.csv'] })
  })

  it("leaves a PDF line anywhere else in the message as Chad's text", () => {
    // Quoted in the middle, or at the other end from where Orbit puts its block.
    const quoted = `Look at this log:\n${fileLine(a)}\nwhy did it fail?`
    expect(parseFileLines(quoted, 'start')).toEqual({ text: quoted, files: [] })
    expect(parseFileLines(quoted, 'end')).toEqual({ text: quoted, files: [] })
    expect(parseFileLines(`Hi\n${fileLine(a)}`, 'start')).toEqual({ text: `Hi\n${fileLine(a)}`, files: [] })
    expect(parseFileLines(`${fileLine(a)}\nHi`, 'end')).toEqual({ text: `${fileLine(a)}\nHi`, files: [] })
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
      'Attached file "a.csv": /x/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.c sv',
      'Attached image "a.png": /x/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.png',
      `Attached PDF "a\\x.pdf": ${b.path}`,
      '  hello  ',
    ]
    for (const text of bad) {
      expect(parseFileLines(text, 'start')).toEqual({ text, files: [] })
      expect(parseFileLines(text, 'end')).toEqual({ text, files: [] })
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
    // An image of a type that does not go inline is a file like any other.
    expect(parseMessage('Look', [{ ...png, mediaType: 'image/tiff', name: 'scan.tiff' }]).images).toEqual([{ ...png, mediaType: 'image/tiff', name: 'scan.tiff' }])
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

describe('mentions', () => {
  it("mentioned keeps the /name words of the message's text now; withCommand and holdReply carry them", () => {
    const typed = mentioned({ text: 'run /simplify, then /code-review', images: [] })
    expect(typed.mentions).toEqual(['simplify', 'code-review'])
    expect('mentions' in mentioned({ text: 'plain words and /usr/bin', images: [] })).toBe(false)
    expect(withCommand(typed)).toEqual({ mentions: ['simplify', 'code-review'] })
    // Two held replies joined: both messages' words, in order.
    const joined = holdReply(holdReply(null, typed), mentioned({ text: 'and /review', images: [] }))
    expect(joined.mentions).toEqual(['simplify', 'code-review', 'review'])
    expect('mentions' in holdReply(null, { text: 'no words', images: [] })).toBe(false)
  })
})
