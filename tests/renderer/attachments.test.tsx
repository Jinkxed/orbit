import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import attachStyles from '../../src/renderer/composer/Attachments.module.css'
import chipStyles from '../../src/renderer/thread/images.module.css'
import { Composer } from '../../src/renderer/composer/Composer'
import { sendMessage } from '../../src/renderer/composer/send'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import type { ComposerMode } from '../../src/renderer/composer/SessionComposer'
import { RunLog } from '../../src/renderer/goal/RunLog'
import { attachmentsTitle, IMAGE_ONLY_TITLE } from '../../src/shared/attachments'
import { ThreadView } from '../../src/renderer/thread/ThreadView'
import { FILE_TOO_LARGE, FILES_TOO_LARGE, IMAGE_TOO_LARGE, MAX_FILE_BYTES, MAX_IMAGE_BYTES, TOO_MANY_FILES } from '../../src/shared/attachments'
import type { Attachment, ImageMediaType } from '../../src/shared/attachments'
import { sessionKey } from '../../src/shared/thread'
import type { SessionRef, SessionThread } from '../../src/shared/thread'
import type { ChangeEvent, NormalizedEvent, OrbitBridge, Run, RunEvent } from '../../src/shared/types'
import { goal, imageUrl, memorySettings, run } from './helpers'

/** A PNG whose bytes are the word `body`, so its base64 is known: btoa(body). */
const png = (body = 'shot-one', name = 'shot.png') => new File([body], name, { type: 'image/png' })
const sent = (body: string, mediaType: ImageMediaType = 'image/png'): Attachment => ({ mediaType, data: btoa(body) })
const dataUrl = (body: string, mediaType = 'image/png') => `data:${mediaType};base64,${btoa(body)}`
/** A PDF whose bytes are `body`, picked or dropped under its file name. */
const pdf = (body = '%PDF-1.7 report', name = 'report.pdf') => new File([body], name, { type: 'application/pdf' })
const sentPdf = (body: string, name: string): Attachment => ({ mediaType: 'application/pdf', data: btoa(body), name })
/** The file tiles (PDFs and any other file) in the composer's strip, by the name each shows. */
const fileTiles = () =>
  Array.from(screen.queryByRole('list', { name: 'Attached files' })?.querySelectorAll(`.${chipStyles.fileTile}`) ?? []).map((t) => t.textContent)

const box = () => screen.getByRole('combobox', { name: 'Message' })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
const surface = () => box().parentElement!
const thumbs = () => screen.queryAllByRole('img', { name: /^Attached image \d+$/ })

/** A paste of these files, with text alongside when given (as a browser fills clipboardData). */
function paste(files: File[], text?: string) {
  return fireEvent.paste(box(), {
    clipboardData: {
      files,
      items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
      types: [...(files.length ? ['Files'] : []), ...(text !== undefined ? ['text/plain'] : [])],
      getData: (t: string) => (t === 'text/plain' ? (text ?? '') : ''),
    },
  })
}

const dragData = (files: File[]) => ({ dataTransfer: { types: ['Files'], files, dropEffect: 'none' } })

function pick(files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
  fireEvent.change(input, { target: { files } })
}

/** Attaches the files by paste and waits until each thumbnail shows. */
async function attach(files: File[]) {
  const before = thumbs().length
  paste(files)
  await waitFor(() => expect(thumbs()).toHaveLength(before + files.length))
}

function replyMode(onReply = vi.fn(async () => {})): Extract<ComposerMode, { kind: 'reply' }> & { onReply: typeof onReply } {
  return { kind: 'reply', model: 'claude-opus-5-5', provider: 'claude', folder: '~/work', onReply }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('attaching images to a message', () => {
  it('a pasted screenshot attaches as a thumbnail and the paste inserts nothing else', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const notPrevented = paste([png('shot-one')])
    expect(notPrevented).toBe(false)
    const [img] = await screen.findAllByRole('img', { name: 'Attached image 1' })
    expect(img).toHaveAttribute('src', dataUrl('shot-one'))
    expect(img).toHaveAttribute('decoding', 'async')
    expect(within(screen.getByRole('list', { name: 'Attached files' })).getAllByRole('listitem')).toHaveLength(1)
  })

  it('pasted text still pastes as usual, alone or alongside an image', async () => {
    render(<SessionComposer mode={replyMode()} />)
    // Text alone: the browser's own paste goes ahead and nothing attaches.
    expect(paste([], 'plain words')).toBe(true)
    expect(thumbs()).toHaveLength(0)
    // An image with text: the image attaches and the text paste is not blocked.
    expect(paste([png('shot-two')], 'caption')).toBe(true)
    await waitFor(() => expect(thumbs()).toHaveLength(1))
    expect(thumbs()[0]).toHaveAttribute('src', dataUrl('shot-two'))
  })

  it('a file copied in Finder attaches without its file name landing in the text', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const file = png('shot-three')
    // Finder puts the file's name on the clipboard as text beside the file.
    expect(paste([file], file.name)).toBe(false)
    await waitFor(() => expect(thumbs()).toHaveLength(1))
  })

  it('files dragged over the composer show the drop state, and dropped images attach', async () => {
    render(<SessionComposer mode={replyMode()} />)
    expect(surface()).not.toHaveClass(attachStyles.dropping!)
    fireEvent.dragEnter(surface(), dragData([]))
    expect(surface()).toHaveClass(attachStyles.dropping!)
    fireEvent.dragLeave(surface(), { relatedTarget: null })
    expect(surface()).not.toHaveClass(attachStyles.dropping!)
    fireEvent.dragEnter(surface(), dragData([]))
    const notPrevented = fireEvent.drop(surface(), dragData([png('dropped'), png('dropped-too', 'b.png')]))
    // The drop is taken: Electron does not open the file in place of the app.
    expect(notPrevented).toBe(false)
    expect(surface()).not.toHaveClass(attachStyles.dropping!)
    await waitFor(() => expect(thumbs()).toHaveLength(2))
    expect(thumbs().map((i) => i.getAttribute('src'))).toEqual([dataUrl('dropped'), dataUrl('dropped-too')])
  })

  it('the paperclip opens the file picker, and picked images attach', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    // Any file can be picked: the picker narrows to no type.
    expect(input).not.toHaveAttribute('accept')
    expect(input).toHaveAttribute('multiple')
    const click = vi.spyOn(input, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Attach files' }))
    expect(click).toHaveBeenCalledTimes(1)
    pick([new File(['jpeg-bytes'], 'photo.jpg', { type: 'image/jpeg' })])
    await waitFor(() => expect(thumbs()).toHaveLength(1))
    expect(thumbs()[0]).toHaveAttribute('src', dataUrl('jpeg-bytes', 'image/jpeg'))
  })

  it('a file of any other type attaches as a named tile beside the images, with no reason shown', async () => {
    render(<SessionComposer mode={replyMode()} />)
    pick([new File(['notes'], 'notes.txt', { type: 'text/plain' }), png('fine'), new File(['all:'], 'Makefile', { type: '' })])
    await waitFor(() => expect(fileTiles()).toEqual(['notes.txt', 'Makefile']))
    expect(thumbs()).toHaveLength(1)
    expect(thumbs()[0]).toHaveAttribute('src', dataUrl('fine'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeInTheDocument()
  })

  it('an empty file attaches and goes with no bytes; an empty image is still refused as unreadable', async () => {
    const onReply = vi.fn<(text: string, files: Attachment[]) => Promise<void>>(async () => {})
    render(<SessionComposer mode={replyMode(onReply)} />)
    pick([new File([], '.env', { type: '' }), new File([], 'empty.png', { type: 'image/png' })])
    await waitFor(() => expect(fileTiles()).toEqual(['.env']))
    expect(screen.getByRole('alert')).toHaveTextContent('A file could not be read')
    expect(thumbs()).toHaveLength(0)
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('', [{ mediaType: 'application/octet-stream', data: '', name: '.env' }]))
  })

  it('sends any other file with its name, a file the system gave no type as unknown, and an image of another type as a file', async () => {
    const onReply = vi.fn<(text: string, files: Attachment[]) => Promise<void>>(async () => {})
    render(<SessionComposer mode={replyMode(onReply)} />)
    pick([
      new File(['a,b\n1,2'], 'q3.csv', { type: 'text/csv' }),
      new File(['all:'], 'Makefile', { type: '' }),
      new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }),
    ])
    await waitFor(() => expect(fileTiles()).toEqual(['q3.csv', 'Makefile', 'logo.svg']))
    type('Look at these')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() =>
      expect(onReply).toHaveBeenCalledWith('Look at these', [
        { mediaType: 'text/csv', data: btoa('a,b\n1,2'), name: 'q3.csv' },
        { mediaType: 'application/octet-stream', data: btoa('all:'), name: 'Makefile' },
        { mediaType: 'image/svg+xml', data: btoa('<svg/>'), name: 'logo.svg' },
      ]),
    )
  })

  it('an image over 5 MB is refused with the reason', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const big = png('big')
    Object.defineProperty(big, 'size', { value: MAX_IMAGE_BYTES + 1 })
    const edge = png('edge', 'edge.png')
    Object.defineProperty(edge, 'size', { value: MAX_IMAGE_BYTES })
    pick([big, edge])
    expect(await screen.findByRole('alert')).toHaveTextContent(IMAGE_TOO_LARGE)
    expect(IMAGE_TOO_LARGE).toBe('Images over 5 MB cannot be attached')
    // Exactly 5 MB is allowed.
    await waitFor(() => expect(thumbs()).toHaveLength(1))
    expect(thumbs()[0]).toHaveAttribute('src', dataUrl('edge'))
  })

  it('an eleventh image is refused with the reason, also across separate pastes', async () => {
    render(<SessionComposer mode={replyMode()} />)
    // Two pastes in the same moment: the second sees the first's images though none is read yet.
    paste(Array.from({ length: 6 }, (_, i) => png(`a${i}`, `a${i}.png`)))
    paste(Array.from({ length: 5 }, (_, i) => png(`b${i}`, `b${i}.png`)))
    await waitFor(() => expect(thumbs()).toHaveLength(10))
    expect(screen.getByRole('alert')).toHaveTextContent(TOO_MANY_FILES)
    expect(TOO_MANY_FILES).toBe('At most 10 files per message')
    // The first ten kept their order; the eleventh (b4) is the one left out.
    expect(thumbs().map((i) => i.getAttribute('src'))).not.toContain(dataUrl('b4'))
  })

  it('an image that cannot be read (no bytes) is left out with the reason', async () => {
    render(<SessionComposer mode={replyMode()} />)
    pick([new File([], 'empty.png', { type: 'image/png' }), png('ok')])
    await waitFor(() => expect(thumbs()).toHaveLength(1))
    expect(screen.getByRole('alert')).toHaveTextContent('A file could not be read')
    expect(thumbs()[0]).toHaveAttribute('src', dataUrl('ok'))
  })

  it('the remove button takes out that image and clears the last reason', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const big = png('big')
    Object.defineProperty(big, 'size', { value: MAX_IMAGE_BYTES + 1 })
    pick([big])
    expect(await screen.findByRole('alert')).toHaveTextContent(IMAGE_TOO_LARGE)
    await attach([png('first', '1.png'), png('second', '2.png')])
    fireEvent.click(screen.getByRole('button', { name: 'Remove image 1' }))
    expect(thumbs()).toHaveLength(1)
    expect(thumbs()[0]).toHaveAttribute('src', dataUrl('second'))
    expect(screen.queryByRole('button', { name: 'Remove image 2' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('attaching PDFs to a message', () => {
  it('a picked PDF attaches as a tile showing its file name, with the full name on hover and its own remove button', async () => {
    render(<SessionComposer mode={replyMode()} />)
    pick([pdf('%PDF a', 'Quarterly pricing review for the enterprise tier.pdf')])
    await waitFor(() => expect(fileTiles()).toEqual(['Quarterly pricing review for the enterprise tier.pdf']))
    const tile = screen.getByTitle('Quarterly pricing review for the enterprise tier.pdf')
    expect(tile).toHaveClass(chipStyles.file!, chipStyles.fileTile!)
    // A PDF is no image: no thumbnail shows for it.
    expect(thumbs()).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Remove Quarterly pricing review for the enterprise tier.pdf' }))
    expect(fileTiles()).toEqual([])
  })

  it('a dropped PDF attaches beside a dropped image, in the order they came', async () => {
    render(<SessionComposer mode={replyMode()} />)
    fireEvent.dragEnter(surface(), dragData([]))
    fireEvent.drop(surface(), dragData([pdf('%PDF b', 'spec.pdf'), png('beside')]))
    await waitFor(() => expect(thumbs()).toHaveLength(1))
    expect(fileTiles()).toEqual(['spec.pdf'])
    const items = within(screen.getByRole('list', { name: 'Attached files' })).getAllByRole('listitem')
    expect(items.map((li) => li.textContent === 'spec.pdf')).toEqual([true, false])
    // Images are numbered among themselves.
    expect(screen.getByRole('button', { name: 'Remove image 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove spec.pdf' })).toBeInTheDocument()
  })

  it('a pasted PDF attaches and its name, copied with it from Finder, stays out of the text', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const file = pdf('%PDF c', 'notes.pdf')
    expect(paste([file], file.name)).toBe(false)
    await waitFor(() => expect(fileTiles()).toEqual(['notes.pdf']))
    expect(box()).toHaveValue('')
  })

  it('a PDF alone is a message, and the send carries its type, bytes and file name', async () => {
    const onReply = vi.fn(async () => {})
    render(<SessionComposer mode={replyMode(onReply)} />)
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    pick([pdf('%PDF-1.7 body', 'report.pdf')])
    await waitFor(() => expect(fileTiles()).toEqual(['report.pdf']))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('', [{ mediaType: 'application/pdf', data: btoa('%PDF-1.7 body'), name: 'report.pdf' }]))
    await waitFor(() => expect(fileTiles()).toEqual([]))
  })

  it('an image and a PDF go together; the image carries no name', async () => {
    const onReply = vi.fn<(text: string, files: Attachment[]) => Promise<void>>(async () => {})
    render(<SessionComposer mode={replyMode(onReply)} />)
    pick([png('pic'), pdf('%PDF d', 'deck.pdf')])
    await waitFor(() => expect(fileTiles()).toEqual(['deck.pdf']))
    await waitFor(() => expect(thumbs()).toHaveLength(1))
    type('Both of these')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('Both of these', [sent('pic'), sentPdf('%PDF d', 'deck.pdf')]))
    expect(Object.keys(onReply.mock.calls[0]![1][0]!)).toEqual(['mediaType', 'data'])
  })

  it('each type keeps its own size limit: a PDF over 10 MB and an image over 5 MB are refused; a 6 MB PDF attaches', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const hugePdf = pdf('%PDF huge', 'huge.pdf')
    Object.defineProperty(hugePdf, 'size', { value: MAX_FILE_BYTES + 1 })
    const midPdf = pdf('%PDF mid', 'mid.pdf')
    Object.defineProperty(midPdf, 'size', { value: 6 * 1024 * 1024 })
    pick([hugePdf, midPdf])
    expect(await screen.findByRole('alert')).toHaveTextContent(FILE_TOO_LARGE)
    expect(FILE_TOO_LARGE).toBe('Files over 10 MB cannot be attached')
    await waitFor(() => expect(fileTiles()).toEqual(['mid.pdf']))

    const bigImage = png('six', 'six.png')
    Object.defineProperty(bigImage, 'size', { value: 6 * 1024 * 1024 })
    pick([bigImage])
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(IMAGE_TOO_LARGE))
    expect(thumbs()).toHaveLength(0)
  })

  it('takes at most 10 MB of files in one message: one that would pass it is refused, the rest attach', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const sized = (file: File, mb: number) => {
      Object.defineProperty(file, 'size', { value: mb * 1024 * 1024 })
      return file
    }
    pick([sized(pdf('%PDF a', 'a.pdf'), 6), sized(pdf('%PDF b', 'b.pdf'), 6), sized(png('small', 'small.png'), 3)])
    expect(await screen.findByRole('alert')).toHaveTextContent(FILES_TOO_LARGE)
    await waitFor(() => expect(fileTiles()).toEqual(['a.pdf']))
    expect(thumbs()).toHaveLength(1)
  })

  it('a PDF exactly at 10 MB attaches', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const edge = pdf('%PDF edge', 'edge.pdf')
    Object.defineProperty(edge, 'size', { value: MAX_FILE_BYTES })
    pick([edge])
    await waitFor(() => expect(fileTiles()).toEqual(['edge.pdf']))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('any other file keeps the 10 MB file limit: one over it is refused with the reason, one at it attaches', async () => {
    render(<SessionComposer mode={replyMode()} />)
    const huge = new File(['a,b'], 'huge.csv', { type: 'text/csv' })
    Object.defineProperty(huge, 'size', { value: MAX_FILE_BYTES + 1 })
    const edge = new File(['words'], 'edge.log', { type: 'text/plain' })
    Object.defineProperty(edge, 'size', { value: MAX_FILE_BYTES })
    pick([huge, edge])
    expect(await screen.findByRole('alert')).toHaveTextContent(FILE_TOO_LARGE)
    await waitFor(() => expect(fileTiles()).toEqual(['edge.log']))
  })

  it('PDFs and images count together toward the ten-file limit', async () => {
    render(<SessionComposer mode={replyMode()} />)
    pick([...Array.from({ length: 5 }, (_, i) => png(`p${i}`, `p${i}.png`)), ...Array.from({ length: 6 }, (_, i) => pdf(`%PDF ${i}`, `d${i}.pdf`))])
    await waitFor(() => expect(fileTiles()).toHaveLength(5))
    expect(thumbs()).toHaveLength(5)
    expect(screen.getByRole('alert')).toHaveTextContent(TOO_MANY_FILES)
    expect(fileTiles()).not.toContain('d5.pdf')
  })
})

describe('sending attached images', () => {
  const g = goal({ id: 'g1', title: 'Pricing model' })

  function fakeRuns(overrides: Partial<OrbitBridge['runs']> = {}): OrbitBridge['runs'] {
    return {
      start: vi.fn().mockResolvedValue(run({ id: 'new', goalId: 'g1', provider: 'claude' })),
      continue: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn().mockResolvedValue(undefined),
      setFast: vi.fn().mockResolvedValue(undefined),
      setEffort: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      resolveDelivery: vi.fn().mockResolvedValue({ ok: true }),
      listForGoal: vi.fn().mockResolvedValue([]),
      events: vi.fn().mockResolvedValue([]),
      markSeen: vi.fn().mockResolvedValue(undefined),
      previewHandoff: vi.fn(),
      ...overrides,
    }
  }

  const renderGoalComposer = (runs: OrbitBridge['runs'], lastRun: Run | null) =>
    render(
      <Composer goalId="g1"
        lastRun={lastRun}
        busy={false}
        onSend={(action, text, images) => sendMessage(runs, g, action, text, images)}
        onPreviewHandoff={(fromRunId) => runs.previewHandoff(g.id, fromRunId)}
      />,
    )

  it('goal composer, continue: the images go to runs.continue and clear once sent', async () => {
    const runs = fakeRuns()
    renderGoalComposer(runs, run({ id: 'r9', goalId: 'g1', provider: 'claude' }))
    await attach([png('one', '1.png'), png('two', '2.png')])
    type('What is off in these?')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Claude' }))
    await waitFor(() => expect(runs.continue).toHaveBeenCalledWith('r9', 'What is off in these?', [sent('one'), sent('two')]))
    await waitFor(() => expect(thumbs()).toHaveLength(0))
    expect(box()).toHaveValue('')
  })

  it('goal composer, new run: an image alone is a message, and it goes to runs.start', async () => {
    const runs = fakeRuns()
    renderGoalComposer(runs, null)
    const start = screen.getByRole('button', { name: 'Start with Claude' })
    expect(start).toBeDisabled()
    await attach([png('alone')])
    expect(start).toBeEnabled()
    fireEvent.click(start)
    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'claude', '', { model: 'claude-opus-5-5', effort: 'high', fast: false, images: [sent('alone')] }),
    )
    await waitFor(() => expect(thumbs()).toHaveLength(0))
  })

  it('goal composer, handoff: the images go with the run the preview starts', async () => {
    const runs = fakeRuns({
      previewHandoff: vi.fn().mockResolvedValue({ goalId: 'g1', objective: 'Pricing', decisions: [], openQuestions: [], files: [], fromRunId: 'r9' }),
    })
    renderGoalComposer(runs, run({ id: 'r9', goalId: 'g1', provider: 'codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    fireEvent.click(screen.getByRole('button', { name: /Model: GPT-6.2 Sol/ }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    await attach([png('handoff')])
    type('Take it from here')
    fireEvent.click(screen.getByRole('button', { name: 'Hand off to Claude' }))
    const dialog = await screen.findByRole('dialog', { name: 'Hand off to Claude' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1))
    const [, provider, text, opts] = vi.mocked(runs.start).mock.calls[0]!
    expect([provider, text]).toEqual(['claude', 'Take it from here'])
    expect(opts.images).toEqual([sent('handoff')])
    expect(opts.handoff?.fromRunId).toBe('r9')
    await waitFor(() => expect(thumbs()).toHaveLength(0))
  })

  it('goal composer: a failed send keeps the images and the text, and says why', async () => {
    const runs = fakeRuns({ continue: vi.fn().mockRejectedValue(new Error('The run is gone')) })
    renderGoalComposer(runs, run({ id: 'r9', goalId: 'g1', provider: 'claude' }))
    await attach([png('keep')])
    type('Look')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Claude' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The run is gone')
    expect(thumbs()).toHaveLength(1)
    expect(thumbs()[0]).toHaveAttribute('src', dataUrl('keep'))
    expect(box()).toHaveValue('Look')
  })

  it('goal composer: a text-only message goes to runs.continue with an empty images list', async () => {
    const runs = fakeRuns()
    renderGoalComposer(runs, run({ id: 'r9', goalId: 'g1', provider: 'claude' }))
    type('Just words')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Claude' }))
    await waitFor(() => expect(runs.continue).toHaveBeenCalled())
    expect(vi.mocked(runs.continue).mock.calls[0]).toEqual(['r9', 'Just words', []])
  })

  it('an image still being read holds the send until its thumbnail shows', async () => {
    const onReply = vi.fn(async () => {})
    render(<SessionComposer mode={replyMode(onReply)} />)
    type('Look')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    paste([png('slow')])
    // The paste is still being read: Send is off and Enter sends nothing.
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onReply).not.toHaveBeenCalled()
    await waitFor(() => expect(thumbs()).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('Look', [sent('slow')]))
  })

  it('images attached while a send is in flight stay once it lands; only the sent ones clear', async () => {
    let deliver!: () => void
    const onReply = vi.fn(() => new Promise<void>((resolve) => (deliver = resolve)))
    render(<SessionComposer mode={replyMode(onReply)} />)
    await attach([png('first', '1.png')])
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onReply).toHaveBeenCalledWith('', [sent('first')])
    await attach([png('later', '2.png')])
    await act(async () => deliver())
    await waitFor(() => expect(thumbs()).toHaveLength(1))
    expect(thumbs()[0]).toHaveAttribute('src', dataUrl('later'))
  })

  it('new session: the images go with the session start, and clear once started', async () => {
    const onStart = vi.fn(async () => {})
    render(
      <SessionComposer
        mode={{
          kind: 'start',
          onStart,
          folders: vi.fn(async () => ['/Users/me/work/vale']),
          chooseFolder: vi.fn(async () => null),
          settings: memorySettings(),
        }}
      />,
    )
    await screen.findByRole('button', { name: 'Folder: vale' })
    await attach([png('board')])
    type('Fix this layout')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith({
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        fast: false,
        folder: '/Users/me/work/vale',
        permissionProfile: 'auto',
        text: 'Fix this layout',
        images: [sent('board')],
      }),
    )
    await waitFor(() => expect(thumbs()).toHaveLength(0))
  })

  it('reply: an image-only reply sends, and a failure keeps the image', async () => {
    const onReply = vi.fn(async () => {}).mockRejectedValueOnce(new Error('The session is busy'))
    render(<SessionComposer mode={replyMode(onReply)} />)
    const sendButton = () => screen.getByRole('button', { name: 'Send' })
    expect(sendButton()).toBeDisabled()
    await attach([png('reply')])
    expect(sendButton()).toBeEnabled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('The session is busy')
    expect(onReply).toHaveBeenLastCalledWith('', [sent('reply')])
    expect(thumbs()).toHaveLength(1)
    fireEvent.click(sendButton())
    await waitFor(() => expect(onReply).toHaveBeenCalledTimes(2))
    expect(onReply).toHaveBeenLastCalledWith('', [sent('reply')])
    await waitFor(() => expect(thumbs()).toHaveLength(0))
  })
})

const RUN_REF: SessionRef = { type: 'run', id: 'r1' }

function threadData(over: Partial<SessionThread> = {}): SessionThread {
  return {
    ref: RUN_REF,
    provider: 'claude',
    title: 'Fix the header',
    sync: null,
    renamable: true,
    folder: '~/work/vale',
    status: { text: 'Finished', tone: 'tertiary' },
    working: false,
    thread: { items: [{ kind: 'user', id: 'u1', text: 'Fix the header', at: null }] },
    run: run({ id: 'r1', goalId: null, provider: 'claude' }),
    pending: [],
    approvals: [],
    opensIn: null,
    resumeCommand: null,
    reply: { mode: 'continue', message: null },
    held: [],
    shells: [],
    shellsKey: 'run:r1',
    queued: [],
    tasks: null,
    ...over,
  }
}

function threadBridge(data: SessionThread) {
  const fake = {
    sessions: {
      thread: vi.fn(async () => data),
      watch: vi.fn(async () => {}),
      unwatch: vi.fn(async () => {}),
      reply: vi.fn(async (ref: SessionRef) => ref),
    },
    attachments: { url: vi.fn(imageUrl) },
    pending: { answer: vi.fn() },
    approvals: { answer: vi.fn(), full: vi.fn() },
    runs: { interrupt: vi.fn(async () => {}), markSeen: vi.fn(async () => {}) },
    outside: { open: vi.fn(async () => {}) },
    openExternal: vi.fn(async () => {}),
    onChange: (_cb: (e: ChangeEvent) => void) => () => {},
  }
  return { fake, bridge: fake as unknown as OrbitBridge }
}

describe('sent images in a thread', () => {
  it('a reply from the thread view passes its images to sessions.reply', async () => {
    const { fake, bridge } = threadBridge(threadData())
    render(<ThreadView bridge={bridge} sessionRef={RUN_REF} onBack={() => {}} onShow={() => {}} />)
    await screen.findByRole('combobox', { name: 'Message' })
    await attach([png('thread')])
    type('Same bug here')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledWith(RUN_REF, 'Same bug here', [sent('thread')]))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Thread' })).queryAllByRole('img')).toHaveLength(0))
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Attached files' })).not.toBeInTheDocument())
  })

  it('a held reply shows its images, loaded from where main saved them', async () => {
    const path = '/Users/you/Library/Application Support/Orbit/Data/attachments/a.png'
    const { fake, bridge } = threadBridge(
      threadData({ reply: { mode: 'hold', message: 'Your reply sends when it is quiet' }, held: [{ text: '', images: [{ path, mediaType: 'image/png' }], shells: [], error: null }] }),
    )
    render(<ThreadView bridge={bridge} sessionRef={RUN_REF} onBack={() => {}} onShow={() => {}} />)
    const held = await screen.findByRole('region', { name: 'Held reply' })
    const img = within(held).getByRole('img', { name: 'Attached image 1' })
    expect(img).toHaveAttribute('src', imageUrl(path))
    expect(fake.attachments.url).toHaveBeenCalledWith(path)
    expect(within(held).getByText('Your reply sends when it is quiet')).toBeInTheDocument()
  })

  it("a user message's PDFs from history show as chips by name, beside its images", async () => {
    const { bridge } = threadBridge(
      threadData({
        thread: {
          items: [{ kind: 'user', id: 'u1', text: 'Read these', at: null, images: [dataUrl('pic')], files: ['report.pdf', 'appendix.pdf'] }],
        },
      }),
    )
    render(<ThreadView bridge={bridge} sessionRef={RUN_REF} onBack={() => {}} onShow={() => {}} />)
    const thread = await screen.findByRole('list', { name: 'Thread' })
    const chips = within(thread).getByRole('list', { name: 'Sent files' })
    expect(within(chips).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['report.pdf', 'appendix.pdf'])
    expect(within(chips).getByTitle('report.pdf')).toBeInTheDocument()
    expect(within(thread).getAllByRole('img', { name: /^Attached image/ })).toHaveLength(1)
    expect(within(thread).getByText('Read these')).toBeInTheDocument()
  })

  it('a PDF-only message shows its chip and no image row', async () => {
    const { bridge } = threadBridge(threadData({ thread: { items: [{ kind: 'user', id: 'u1', text: '', at: null, files: ['report.pdf'] }] } }))
    render(<ThreadView bridge={bridge} sessionRef={RUN_REF} onBack={() => {}} onShow={() => {}} />)
    const thread = await screen.findByRole('list', { name: 'Thread' })
    expect(within(thread).getByTitle('report.pdf')).toHaveTextContent('report.pdf')
    expect(within(thread).queryAllByRole('img')).toHaveLength(0)
  })

  it('a PDF that arrives on a re-read of the same message shows', async () => {
    const items: SessionThread['thread'] = { items: [{ kind: 'user', id: 'u1', text: 'See attached', at: null }] }
    const { fake, bridge } = threadBridge(threadData({ thread: items }))
    let change: (e: ChangeEvent) => void = () => {}
    ;(fake as { onChange: unknown }).onChange = (cb: (e: ChangeEvent) => void) => ((change = cb), () => {})
    render(<ThreadView bridge={bridge} sessionRef={RUN_REF} onBack={() => {}} onShow={() => {}} />)
    await screen.findByText('See attached')
    expect(screen.queryByRole('list', { name: 'Sent files' })).not.toBeInTheDocument()
    fake.sessions.thread.mockResolvedValue(
      threadData({ thread: { items: [{ kind: 'user', id: 'u1', text: 'See attached', at: null, files: ['late.pdf'] }] } }),
    )
    act(() => change({ kind: 'thread', key: sessionKey(RUN_REF) }))
    expect(await screen.findByTitle('late.pdf')).toBeInTheDocument()
  })

  it('a held reply shows its PDF by name', async () => {
    const path = '/Users/you/Library/Application Support/Orbit/Data/attachments/b.pdf'
    const { fake, bridge } = threadBridge(
      threadData({
        reply: { mode: 'hold', message: 'Your reply sends when it is quiet' },
        held: [{ text: 'Here', images: [{ path, mediaType: 'application/pdf', name: 'brief.pdf' }], shells: [], error: null }],
      }),
    )
    render(<ThreadView bridge={bridge} sessionRef={RUN_REF} onBack={() => {}} onShow={() => {}} />)
    const held = await screen.findByRole('region', { name: 'Held reply' })
    expect(within(within(held).getByRole('list', { name: 'Sent files' })).getByText('brief.pdf')).toBeInTheDocument()
    expect(within(held).queryAllByRole('img')).toHaveLength(0)
    // A PDF has no thumbnail to load.
    expect(fake.attachments.url).not.toHaveBeenCalled()
  })
})

describe('a session started with files and no text', () => {
  it('is titled by its first PDF, else as an attached image, else nothing', () => {
    expect(attachmentsTitle([{ mediaType: 'image/png' }, { mediaType: 'application/pdf', name: 'spec.pdf' }, { mediaType: 'application/pdf', name: 'b.pdf' }])).toBe('spec.pdf')
    expect(attachmentsTitle([{ mediaType: 'image/png' }])).toBe(IMAGE_ONLY_TITLE)
    expect(attachmentsTitle([])).toBe('')
    expect(attachmentsTitle()).toBe('')
  })
})

describe('sent images in the run log', () => {
  const r = run({ id: 'r1', goalId: 'g1', provider: 'claude' })
  const at = '2026-11-25T10:00:00.000Z'
  const ev = (seq: number, event: NormalizedEvent): RunEvent => ({ runId: 'r1', seq, cursor: seq, at, event })
  const A = '/orbit/attachments/a.png'
  const B = '/orbit/attachments/b.jpg'
  const withImages: NormalizedEvent = {
    type: 'message',
    role: 'user',
    text: 'Why does this overflow?',
    final: true,
    images: [
      { path: A, mediaType: 'image/png' },
      { path: B, mediaType: 'image/jpeg' },
    ],
  }

  const shown = () => screen.queryAllByRole('img', { name: /^Attached image/ })

  it("shows a user message's images as thumbnails, each loaded from its attachments.url", () => {
    const url = vi.fn(imageUrl)
    render(<RunLog runs={[r]} events={[ev(1, withImages)]} imageUrl={url} />)
    expect(shown().map((i) => i.getAttribute('src'))).toEqual([imageUrl(A), imageUrl(B)])
    expect(url.mock.calls.map((c) => c[0])).toEqual([A, B])
    expect(screen.getByText('Why does this overflow?')).toBeInTheDocument()
  })

  it('an image that fails to load is left out rather than shown broken', () => {
    render(<RunLog runs={[r]} events={[ev(1, withImages)]} imageUrl={imageUrl} />)
    fireEvent.error(shown()[1]!)
    expect(shown().map((i) => i.getAttribute('src'))).toEqual([imageUrl(A)])
  })

  it('an image-only message shows its images and no empty text line', () => {
    const imageOnly: NormalizedEvent = { ...withImages, text: '' }
    render(<RunLog runs={[r]} events={[ev(1, imageOnly)]} imageUrl={imageUrl} />)
    expect(shown()).toHaveLength(2)
    const you = screen.getByText('You').parentElement!
    // "You" and the images row, and no empty message line after them.
    expect(you.children).toHaveLength(2)
    expect(you.lastElementChild!.querySelectorAll('img')).toHaveLength(2)
  })

  it("shows a sent message's PDFs as chips by name, after its images, and loads no thumbnail for them", () => {
    const withPdf: NormalizedEvent = {
      ...withImages,
      images: [
        { path: A, mediaType: 'image/png' },
        { path: '/orbit/attachments/c.pdf', mediaType: 'application/pdf', name: 'contract.pdf' },
        { path: '/orbit/attachments/d.pdf', mediaType: 'application/pdf', name: 'terms.pdf' },
      ],
    }
    const url = vi.fn(imageUrl)
    render(<RunLog runs={[r]} events={[ev(1, withPdf)]} imageUrl={url} />)
    expect(shown().map((i) => i.getAttribute('src'))).toEqual([imageUrl(A)])
    expect(url.mock.calls.map((c) => c[0])).toEqual([A])
    const chips = screen.getByRole('list', { name: 'Sent files' })
    expect(within(chips).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['contract.pdf', 'terms.pdf'])
    const you = screen.getByText('You').parentElement!
    expect(Array.from(you.children).indexOf(chips)).toBeGreaterThan(Array.from(you.children).indexOf(shown()[0]!.parentElement!))
  })
})

describe('fixture bridge', () => {
  it('stores sent images and hands back their data URLs for the run log and the thread', async () => {
    const { createFixtureBridge } = await import('../../src/renderer/fixtures/goals.fixture')
    const bridge = createFixtureBridge({ goals: [goal({ id: 'g1', title: 'Pricing' })] })
    const started = await bridge.runs.start('g1', 'claude', 'Look', { model: 'claude-opus-5-5', effort: 'high', fast: false, images: [sent('first')] })
    await bridge.runs.continue(started.id, '', [sent('second', 'image/webp')])
    const events = await bridge.runs.events('g1', 0)
    const stored = events.flatMap((e) => (e.event.type === 'message' && e.event.images ? e.event.images : []))
    expect(stored.map((i) => i.mediaType)).toEqual(['image/png', 'image/webp'])
    expect(stored[0]!.path).toMatch(/\/attachments\/.+\.png$/)
    expect(stored[1]!.path).toMatch(/\/attachments\/.+\.webp$/)
    expect(bridge.attachments.url(stored[0]!.path)).toBe(dataUrl('first'))
    expect(bridge.attachments.url(stored[1]!.path)).toBe(dataUrl('second', 'image/webp'))
    expect(bridge.attachments.url('/etc/passwd')).toBe('')

    const session = await bridge.sessions.start({
      provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false, folder: '/Users/you/work', permissionProfile: 'auto', text: '', images: [sent('board')],
    })
    const view = await bridge.sessions.thread({ type: 'run', id: session.id })
    expect(view.thread!.items[0]).toMatchObject({ kind: 'user', text: '', images: [dataUrl('board')] })
    await act(async () => {
      await bridge.sessions.reply({ type: 'run', id: session.id }, 'And this', [sent('third')])
    })
    const after = await bridge.sessions.thread({ type: 'run', id: session.id })
    expect(after.thread!.items.at(-1)).toMatchObject({ kind: 'user', text: 'And this', images: [dataUrl('third')] })
  })

  it('keeps a PDF by name: a PDF-only session is titled by it, and its thread shows the name, not a thumbnail', async () => {
    const { createFixtureBridge } = await import('../../src/renderer/fixtures/goals.fixture')
    const bridge = createFixtureBridge({ goals: [goal({ id: 'g1', title: 'Pricing' })] })
    const session = await bridge.sessions.start({
      provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false, folder: '/Users/you/work', permissionProfile: 'auto', text: '', images: [sentPdf('%PDF f', 'terms.pdf')],
    })
    expect(session.title).toBe('terms.pdf')
    const view = await bridge.sessions.thread({ type: 'run', id: session.id })
    const first = view.thread!.items[0]!
    expect(first).toMatchObject({ kind: 'user', text: '', files: ['terms.pdf'] })
    expect(first).not.toHaveProperty('images')

    const started = await bridge.runs.start('g1', 'claude', 'Look', { model: 'claude-opus-5-5', effort: 'high', fast: false, images: [sent('pic'), sentPdf('%PDF g', 'memo.pdf')] })
    const stored = (await bridge.runs.events('g1', 0)).flatMap((e) => (e.runId === started.id && e.event.type === 'message' && e.event.images ? e.event.images : []))
    expect(stored.map((i) => [i.mediaType, 'name' in i ? i.name : undefined])).toEqual([['image/png', undefined], ['application/pdf', 'memo.pdf']])
    expect(stored[1]!.path).toMatch(/\/attachments\/.+\.pdf$/)
  })
})
