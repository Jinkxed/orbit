import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { OpenLink } from '../../src/renderer/openExternal'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PendingCard } from '../../src/renderer/thread/PendingCard'
import { ImageViewer, LocalImageRow } from '../../src/renderer/thread/LocalImages'
import { Markdown } from '../../src/renderer/thread/Markdown'
import { parseInline } from '../../src/renderer/thread/parseMarkdown'
import { imagesInText, LOCAL_IMAGE_SCHEME, localImageUrl } from '../../src/shared/localImages'
import type { PendingRequest } from '../../src/shared/types'

const FOLDER = '/Users/me/work/icon'

/** The local image each thumbnail shows, as main is asked for it: the link and the folder it is in. */
const shownImages = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLButtonElement>('button[data-image-href]')].map((b) => ({ href: b.dataset.imageHref, folder: b.dataset.imageFolder ?? null, src: b.querySelector('img')!.getAttribute('src') }))

const md = (text: string, folder: string | null = FOLDER) => render(<Markdown text={text} folder={folder} onOpenLink={() => {}} />)

afterEach(() => vi.unstubAllGlobals())

describe('parseInline images', () => {
  it('reads ![alt](src) as an image, not as text and a link', () => {
    expect(parseInline('see ![The orrery](renders/orrery.png) here')).toEqual([
      { t: 'text', v: 'see ' },
      { t: 'image', src: 'renders/orrery.png', alt: 'The orrery' },
      { t: 'text', v: ' here' },
    ])
  })

  it('leaves a bang without a link as text, and an escaped one as a literal link', () => {
    expect(parseInline('wow! [a](b)')).toEqual([{ t: 'text', v: 'wow! ' }, { t: 'link', href: 'b', c: [{ t: 'text', v: 'a' }] }])
    expect(parseInline('\\![a](b)')).toEqual([{ t: 'text', v: '!' }, { t: 'link', href: 'b', c: [{ t: 'text', v: 'a' }] }])
  })
})

describe('Markdown local images', () => {
  it('shows an embedded local image as a thumbnail in place of its markup, loaded through main', () => {
    const { container } = md('Here it is:\n\n![orrery](/Users/me/work/icon/orrery.png)')
    expect(shownImages(container)).toEqual([
      { href: '/Users/me/work/icon/orrery.png', folder: FOLDER, src: localImageUrl('/Users/me/work/icon/orrery.png', FOLDER) },
    ])
    expect(container).not.toHaveTextContent('![')
    expect(container).not.toHaveTextContent('orrery')
    expect(screen.getByText('Here it is:')).toBeInTheDocument()
  })

  it('keeps a link to an image as a link and adds its thumbnail under the paragraph, once per image', () => {
    const { container } = md('Pick [orrery](renders/orrery.png) or [eclipse](~/icons/eclipse.jpg), not [orrery](renders/orrery.png).')
    expect(screen.getAllByRole('link', { name: 'orrery' })).toHaveLength(2)
    expect(screen.getByRole('link', { name: 'eclipse' })).toBeInTheDocument()
    expect(shownImages(container).map((i) => i.href)).toEqual(['renders/orrery.png', '~/icons/eclipse.jpg'])
    // Under the words, not inside them.
    const row = container.querySelector('button[data-image-href]')!.parentElement!
    expect(row.closest('p')).toBeNull()
  })

  it('gives an embedded image its words back as a link to the file when its thumbnail cannot show', () => {
    const open = vi.fn()
    const { container } = render(
      <OpenLink.Provider value={open}>
        <Markdown text="![Final render](/Volumes/USB/render.png)" folder={FOLDER} />
      </OpenLink.Provider>,
    )
    expect(screen.queryByRole('link', { name: 'Final render' })).toBeNull()
    fireEvent.error(container.querySelector('img')!)
    fireEvent.click(screen.getByRole('link', { name: 'Final render' }))
    expect(open).toHaveBeenCalledWith('/Volumes/USB/render.png', FOLDER)
  })

  it("opens that fallback link through the message's own link handler, as its other links open", () => {
    const shell = vi.fn()
    const thread = vi.fn()
    const { container } = render(
      <OpenLink.Provider value={shell}>
        <Markdown text="![Final render](/Volumes/USB/render.png)" folder={FOLDER} onOpenLink={thread} />
      </OpenLink.Provider>,
    )
    fireEvent.error(container.querySelector('img')!)
    fireEvent.click(screen.getByRole('link', { name: 'Final render' }))
    expect(thread).toHaveBeenCalledWith('/Volumes/USB/render.png', FOLDER)
    expect(shell).not.toHaveBeenCalled()
  })

  it('never loads a web image: it is a link named by its alt text', () => {
    const { container } = md('![chart](https://example.com/c.png?d=secret)')
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('link', { name: 'chart' })).toHaveAttribute('href', 'https://example.com/c.png?d=secret')
  })

  it('shows no thumbnail for a relative image without a folder to find it in, nor for a link to a non-image', () => {
    const { container } = md('![a](renders/a.png) and [notes](notes.md)', null)
    expect(container.querySelector('img')).toBeNull()
    expect(container).toHaveTextContent('a and notes')
  })

  it('leaves no empty paragraph when the words are only emphasis around an image', () => {
    const { container } = md('*![a](/tmp/a.png)*')
    expect(container.querySelector('p')).toBeNull()
    expect(shownImages(container).map((i) => i.href)).toEqual(['/tmp/a.png'])
  })

  it('makes an embedded image in a heading or table cell a link to it, since only a paragraph has a row', () => {
    const { container } = md('# ![Logo](/a/logo.svg)\n\n| x |\n| - |\n| ![](/a/b.png) |')
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('link', { name: 'Logo' })).toHaveAttribute('href', '/a/logo.svg')
    expect(screen.getByRole('link', { name: 'b.png' })).toHaveAttribute('href', '/a/b.png')
  })
})

describe('imagesInText', () => {
  it('finds absolute, home and relative image paths in plain text, Markdown link targets included, in order', () => {
    const text = 'Compare /tmp/a/sheet.png with ~/x/orrery.PNG (and [eclipse](scratch/eclipse.webp)), then a.jpeg and b.jpg.'
    expect(imagesInText([text], FOLDER).map((i) => i.href)).toEqual(['/tmp/a/sheet.png', '~/x/orrery.PNG', 'scratch/eclipse.webp', 'a.jpeg', 'b.jpg'])
  })

  it('takes a code span or link target whole, spaces included, never a fragment of a longer name', () => {
    expect(imagesInText(['open `My Renders/final A.png` and [b](out/b.png) now'], FOLDER).map((i) => i.href)).toEqual(['My Renders/final A.png', 'out/b.png'])
    // A bracketed target, as Markdown writes one with spaces, and a target with a title.
    expect(imagesInText(['Use [the render](<out/final A.png>) or [c](out/c.png "the third")?'], FOLDER).map((i) => i.href)).toEqual(['out/final A.png', 'out/c.png'])
    // Not a fragment of another name: an image extension followed by more of the name is no image path.
    expect(imagesInText(['see a.png.txt, a.png.bak and `/tmp/Design A.png.zip`'], FOLDER)).toEqual([])
    // Sentence punctuation after a path still ends it.
    expect(imagesInText(['see a.png. Or b.png, or c.png!'], FOLDER).map((i) => i.href)).toEqual(['a.png', 'b.png', 'c.png'])
  })

  it('reads an unclosed link with a long target in one pass, finding nothing in it', () => {
    // Quadratic backtracking here would take minutes; one pass is instant.
    const text = `Use [the render](${'x/'.repeat(100_000)}a.png and wait`
    expect(imagesInText([text], FOLDER).map((i) => i.href)).toEqual([`${'x/'.repeat(100_000)}a.png`])
  })

  it('skips web URLs, non-images, and relative paths when there is no folder', () => {
    expect(imagesInText(['https://x.com/a.png notes.md scratch/b.png /abs/c.gif'], null).map((i) => i.href)).toEqual(['/abs/c.gif'])
  })
})

describe('ImageViewer', () => {
  const images = [
    { href: '/r/orrery.png', folder: null },
    { href: '/r/eclipse.png', folder: null },
    { href: '/r/planet.png', folder: null },
  ]

  it('opens the clicked image full size and steps through its scope with the arrow keys and buttons, wrapping', () => {
    render(
      <ImageViewer>
        <div data-image-scope="">
          <LocalImageRow images={images.slice(0, 2)} />
          <LocalImageRow images={images.slice(2)} />
        </div>
      </ImageViewer>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'View eclipse.png' }))
    const dialog = screen.getByRole('dialog', { name: 'eclipse.png' })
    expect(within(dialog).getByText('2 of 3')).toBeInTheDocument()
    expect(within(dialog).getByRole('img', { name: 'eclipse.png' })).toHaveAttribute('src', localImageUrl('/r/eclipse.png', null))
    fireEvent.keyDown(dialog, { key: 'ArrowRight' })
    expect(screen.getByRole('dialog', { name: 'planet.png' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' })
    expect(screen.getByRole('dialog', { name: 'orrery.png' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Previous image' }))
    expect(screen.getByRole('dialog', { name: 'planet.png' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows, opens and reveals a relative image in its own folder, and gives focus back to its thumbnail on close', async () => {
    const openLink = vi.fn(() => Promise.resolve())
    const revealLink = vi.fn(() => Promise.resolve())
    vi.stubGlobal('orbit', { ...window.orbit, openLink, revealLink })
    render(
      <ImageViewer>
        <LocalImageRow images={[{ href: 'out/a.png', folder: '/w' }]} />
      </ImageViewer>,
    )
    const thumb = screen.getByRole('button', { name: 'View a.png' })
    fireEvent.click(thumb)
    const dialog = screen.getByRole('dialog', { name: 'a.png' })
    expect(within(dialog).getByRole('img', { name: 'a.png' })).toHaveAttribute('src', localImageUrl('out/a.png', '/w'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show in Finder' }))
    expect(openLink).toHaveBeenCalledWith('out/a.png', '/w')
    expect(revealLink).toHaveBeenCalledWith('out/a.png', '/w')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(thumb).toHaveFocus()
  })

  it('steps through the images of the page it opened on, never another page kept mounted beside it', () => {
    render(
      <ImageViewer>
        <div data-image-scope="">
          <LocalImageRow images={images.slice(0, 2)} />
        </div>
        <div data-image-scope="">
          <LocalImageRow images={images.slice(2)} />
        </div>
      </ImageViewer>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'View orrery.png' }))
    expect(within(screen.getByRole('dialog')).getByText('1 of 2')).toBeInTheDocument()
  })

  it('counts an image shown in two rows (read on a step, then linked) once', () => {
    render(
      <ImageViewer>
        <div data-image-scope="">
          <LocalImageRow images={[images[0]!]} />
          <LocalImageRow images={[images[0]!, images[1]!]} />
        </div>
      </ImageViewer>,
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'View orrery.png' })[1]!)
    expect(within(screen.getByRole('dialog', { name: 'orrery.png' })).getByText('1 of 2')).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' })
    expect(screen.getByRole('dialog', { name: 'eclipse.png' })).toBeInTheDocument()
  })

  it('opens the file in its app and shows it in Finder through main, and says why when that fails', async () => {
    const openLink = vi.fn(() => Promise.resolve())
    const revealLink = vi.fn(() => Promise.reject(new Error('No file at /r/orrery.png')))
    vi.stubGlobal('orbit', { ...window.orbit, openLink, revealLink })
    render(
      <ImageViewer>
        <LocalImageRow images={[images[0]!]} />
      </ImageViewer>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'View orrery.png' }))
    const dialog = screen.getByRole('dialog', { name: 'orrery.png' })
    expect(within(dialog).queryByText(/of/)).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open' }))
    expect(openLink).toHaveBeenCalledWith('/r/orrery.png', null)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show in Finder' }))
    expect(revealLink).toHaveBeenCalledWith('/r/orrery.png', null)
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('No file at /r/orrery.png')
  })

  it('shows an image named twice once, and loads each only as it nears the screen', () => {
    const { container } = render(<LocalImageRow images={[images[0]!, images[1]!, images[0]!]} />)
    expect(shownImages(container).map((i) => i.href)).toEqual(['/r/orrery.png', '/r/eclipse.png'])
    expect(container.querySelector('img')).toHaveAttribute('loading', 'lazy')
  })

  it('leaves out an image main would not serve rather than showing it broken', () => {
    const { container } = render(<LocalImageRow images={[{ href: '/gone.png', folder: null }]} />)
    fireEvent.error(container.querySelector('img')!)
    expect(container.querySelector('button')).toBeNull()
  })
})

describe('question cards', () => {
  it('shows the images a question and its answers name above the answers', () => {
    // Claude's AskUserQuestion, as its approval hook holds it.
    const pending: PendingRequest = {
      id: 'p1',
      runId: 'r1',
      providerRequestId: 'q1',
      kind: 'question',
      state: 'open',
      prompt: {
        input: {
          questions: [
            {
              header: 'Icon',
              question: 'Which one? The sheet is scratch/sheet.png.',
              multiSelect: false,
              options: [
                { label: 'Orrery', description: 'Glowing core: /tmp/r/orrery.png' },
                { label: 'Eclipse', description: 'No image named here' },
                // An answer named by its file alone.
                { label: 'renders/planet.png', description: '' },
              ],
            },
          ],
        },
      },
    }
    const { container } = render(<PendingCard pending={pending} folder={FOLDER} onAnswer={() => Promise.resolve({ ok: true })} />)
    expect(screen.getByText('Which one? The sheet is scratch/sheet.png.')).toBeInTheDocument()
    expect(shownImages(container).map((i) => [i.href, i.folder])).toEqual([
      ['scratch/sheet.png', FOLDER],
      ['/tmp/r/orrery.png', FOLDER],
      ['renders/planet.png', FOLDER],
    ])
  })
})

describe('the page CSP', () => {
  it('lets images load from main’s local image scheme, and nothing else from it', () => {
    const html = readFileSync(resolve(__dirname, '../../src/renderer/index.html'), 'utf8')
    const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)![1]!
    const directives = csp.split(';').map((d) => d.trim())
    expect(directives.find((d) => d.startsWith('img-src'))!.split(/\s+/)).toContain(`${LOCAL_IMAGE_SCHEME}:`)
    expect(directives.filter((d) => d.includes(`${LOCAL_IMAGE_SCHEME}:`))).toHaveLength(1)
  })
})
