import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { requestOpenLink } from '../../src/renderer/links/LinkActions'
import { Markdown } from '../../src/renderer/thread/Markdown'
import { SessionLinkCheck, SessionNames } from '../../src/renderer/sessionNames'
import type { OrbitLink } from '../../src/shared/orbitLinks'

vi.mock('../../src/renderer/links/LinkActions', () => ({ requestOpenLink: vi.fn() }))

const RULINGS = '<details><summary>Rulings I made, in order</summary>\n\n1. First **item**\n2. Second item\n   - a detail\n</details>'

const md = (text: string) => <Markdown text={text} onOpenLink={() => {}} />
const show = (text: string) => render(md(text))

describe('Markdown collapsible blocks', () => {
  it('draws <details> as a closed disclosure: its summary shows, its Markdown body waits inside', () => {
    const { container } = show(`Before.\n\n${RULINGS}\n\nAfter.`)
    const details = container.querySelector('details')!
    expect(details).not.toBeNull()
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')).toHaveTextContent('Rulings I made, in order')
    // The body is Markdown, nested list included; no tag shows as text.
    expect(details.querySelector('ol > li > p > strong')).toHaveTextContent('item')
    expect(details.querySelector('ol > li > ul > li')).toHaveTextContent('a detail')
    expect(container).not.toHaveTextContent(/<\/?(details|summary)>/)
    expect(screen.getByText('After.').closest('details')).toBeNull()
  })

  it('starts open with the open attribute, and names a block without a summary as a browser does', () => {
    const { container } = show('<details open>\n<summary>Shown</summary>\n\nBody\n</details>\n\n<details>\nBare\n</details>')
    const [shown, bare] = container.querySelectorAll('details')
    expect(shown!.open).toBe(true)
    expect(bare!.querySelector('summary')).toHaveTextContent('Details')
  })

  it('keeps the disclosure as the reader left it while the turn streams on', () => {
    const { container, rerender } = show(RULINGS)
    fireEvent.click(container.querySelector('summary')!)
    expect(container.querySelector('details')!.open).toBe(true)
    rerender(md(`${RULINGS}\n\nMore text`))
    rerender(md(`${RULINGS}\n\nMore text arriving, then a list:\n\n- one`))
    expect(container.querySelector('details')!.open).toBe(true)
    expect(screen.getByText('one')).toBeInTheDocument()

    fireEvent.click(container.querySelector('summary')!)
    rerender(md(`${RULINGS}\n\nMore text arriving, then a list:\n\n- one\n- two`))
    expect(container.querySelector('details')!.open).toBe(false)
  })

  it('shows an unclosed block as text until it closes, the rest of the message still readable', () => {
    const { container, rerender } = show('<details><summary>Rulings</summary>\n\n1. First\n2. Sec')
    expect(container.querySelector('details')).toBeNull()
    expect(container).toHaveTextContent('<details><summary>Rulings</summary>')
    expect(screen.getByText('Sec')).toBeVisible()
    rerender(md('<details><summary>Rulings</summary>\n\n1. First\n2. Second\n</details>'))
    expect(container.querySelector('details > summary')).toHaveTextContent('Rulings')
  })

  it('keeps every other tag escaped, as text', () => {
    const html = '<script>window.hacked = 1</script>\n\n<img src=x onerror="window.hacked = 1">\n\n<div>boxed</div>\n\n<details class="x"><summary>S</summary>\nBody\n</details>'
    const { container } = show(html)
    expect(container.querySelector('script, img, details, summary')).toBeNull()
    expect(container.querySelectorAll('div')).toHaveLength(1) // the message's own wrapper
    expect((window as { hacked?: number }).hacked).toBeUndefined()
    expect(container).toHaveTextContent('<script>window.hacked = 1</script>')
    expect(container).toHaveTextContent('<img src=x onerror="window.hacked = 1">')
    expect(container).toHaveTextContent('<div>boxed</div>')
    expect(container).toHaveTextContent('<details class="x"><summary>S</summary>')
  })

  it('escapes HTML inside a summary and a body too', () => {
    const { container } = show('<details><summary><img src=x onerror=alert(1)> title</summary>\n\n<b>bold?</b>\n</details>')
    const details = container.querySelector('details')!
    expect(details.querySelector('img, b')).toBeNull()
    expect(details.querySelector('summary')).toHaveTextContent('<img src=x onerror=alert(1)> title')
    expect(details).toHaveTextContent('<b>bold?</b>')
  })
})

describe('Markdown file links', () => {
  it('makes a bare file: URL a link that opens through the shell, as an agent writes one', () => {
    const url = 'file:///Users/example/orbit/scratch-icon/concepts.html'
    const opened: [string, string | null][] = []
    render(<Markdown text={`Here's the link:\n\n**${url}**`} onOpenLink={(href, folder) => opened.push([href, folder])} />)
    fireEvent.click(screen.getByRole('link', { name: url }))
    expect(opened).toEqual([[url, null]])
  })
})

describe('Markdown object links', () => {
  it('keeps author formatting inside a native link and leaves web links alone', () => {
    show('See [**Notes**](orbit://meeting/one) and [the page](https://example.com).')
    const notes = screen.getByRole('link', { name: 'Notes' })
    expect(notes).toHaveAttribute('data-orbit-link', 'meeting')
    expect(notes.querySelector('strong')).toHaveTextContent('Notes')
    expect(notes.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByRole('link', { name: 'the page' })).not.toHaveAttribute('data-orbit-link')
  })

  it('opens a supported target in Orbit and leaves deferred or unknown links inert', () => {
    const onOpenLink = vi.fn()
    render(<Markdown text="[Read the task](ORBIT://task/local-task) [Project](orbit://project/deferred) orbit://unknown/id" onOpenLink={onOpenLink} />)
    fireEvent.click(screen.getByRole('link', { name: 'Read the task' }))
    expect(requestOpenLink).toHaveBeenCalledExactlyOnceWith('orbit://task/local-task')
    expect(onOpenLink).not.toHaveBeenCalled()
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(screen.getByText('Project')).toBeVisible()
  })
})

describe('Markdown session links', () => {
  const REF = '00000002-0000-4000-8000-000000000001'
  const url = `orbit://session/claude/${REF}`
  const names = (link: OrbitLink) => (link.provider === 'claude' && link.ref === REF ? 'agy fork session' : null)

  it("shows a bare session link by the session's name and opens it through the shell", () => {
    const opened: string[] = []
    render(
      <SessionNames.Provider value={names}>
        <Markdown text={`**agy fork session:** it's running now: ${url}. It will:`} onOpenLink={(href) => opened.push(href)} />
      </SessionNames.Provider>,
    )
    const link = screen.getByRole('link', { name: 'agy fork session' })
    expect(link.getAttribute('title')).toBe(url)
    expect(screen.queryByText(url)).toBeNull()
    fireEvent.click(link)
    expect(opened).toEqual([url])
  })

  it("cuts a long name (an untitled session's first message) to one short line", () => {
    const long = `Refactor the billing\nwebhooks ${'and more '.repeat(20)}`
    render(
      <SessionNames.Provider value={() => long}>
        <Markdown text={`Started ${url}`} />
      </SessionNames.Provider>,
    )
    const words = screen.getByRole('link').textContent ?? ''
    expect(words.startsWith('Refactor the billing webhooks and more')).toBe(true)
    expect(Array.from(words)).toHaveLength(60)
    expect(words.endsWith('…')).toBe(true)
  })

  it('defers a hidden reply’s lookup until visible and drops it if the reply goes away', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const check = vi.fn(async () => true)
    try {
      const reply = (href: string) => (
        <SessionLinkCheck.Provider value={check}>
          <Markdown text={href} />
        </SessionLinkCheck.Provider>
      )
      const view = render(reply('orbit://session/codex/old'))
      view.rerender(reply(url))
      expect(check).not.toHaveBeenCalled()
      hidden.mockReturnValue(false)
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(check).toHaveBeenCalledExactlyOnceWith(url)
      expect(screen.getByRole('link').getAttribute('href')).toBe(url)
    } finally {
      hidden.mockRestore()
    }
  })

  it('keeps a dismissed session clickable and only checks board misses', async () => {
    const check = vi.fn(async () => true)
    const hidden = 'orbit://session/codex/019a7c3e-55d1-7f20'
    const message = (suffix: string) => (
      <SessionLinkCheck.Provider value={check}>
        <SessionNames.Provider value={names}>
          <Markdown text={`Started \`${hidden}\`; see [the fork](${url}). ${suffix}`} />
        </SessionNames.Provider>
      </SessionLinkCheck.Provider>
    )
    const view = render(message(''))
    expect((await screen.findByRole('link', { name: 'ChatGPT session 019a7c3e' })).getAttribute('title')).toBe(hidden)
    expect(screen.getByRole('link', { name: 'the fork' }).getAttribute('title')).toBe(url)
    view.rerender(message('More text'))
    expect(check).toHaveBeenCalledExactlyOnceWith(hidden)
  })

  it('leaves unavailable links as plain words, including bare and backticked links, until the session appears', async () => {
    const check = vi.fn(async () => false)
    const open = vi.fn()
    const message = (listed: boolean) => (
      <SessionLinkCheck.Provider value={check}>
        <SessionNames.Provider value={() => listed ? 'Now listed' : null}>
          <Markdown text={`[Orbit **follow-up**](${url}) ${url} \`${url}\``} onOpenLink={open} />
        </SessionNames.Provider>
      </SessionLinkCheck.Provider>
    )
    const view = render(message(false))
    await act(async () => {})
    expect(screen.queryByRole('link')).toBeNull()
    expect(view.container.textContent).toBe('Orbit follow-up Session unavailable Session unavailable')
    expect(view.container.innerHTML).not.toContain(REF)
    fireEvent.click(screen.getByText('follow-up'))
    expect(open).not.toHaveBeenCalled()
    view.rerender(message(true))
    fireEvent.click(screen.getByRole('link', { name: 'Orbit follow-up' }))
    expect(open).toHaveBeenCalledExactlyOnceWith(url, null)
    view.rerender(message(false))
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('cannot reuse an earlier success for a different URL or a failed check', async () => {
    const check = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('offline'))
    const message = (href: string) => (
      <SessionLinkCheck.Provider value={check}>
        <Markdown text={`[Follow-up](${href})`} />
      </SessionLinkCheck.Provider>
    )
    const view = render(message(url))
    await screen.findByRole('link')
    view.rerender(message('orbit://session/codex/worker'))
    expect(screen.queryByRole('link')).toBeNull()
    await act(async () => {})
    expect(screen.queryByRole('link')).toBeNull()
  })
})

describe('Markdown runnable blocks', () => {
  const runnable = (text: string) => render(<Markdown text={text} onOpenLink={() => {}} onRunCommand={() => {}} />)
  const block = (code: string, lang = 'sh') => `\`\`\`${lang}\n${code}\n\`\`\``

  it('offers no Run for a shell block holding a tag character or a direction mark: it only copies', () => {
    for (const code of ['ls -la\u{E0041}', 'echo \u200fhi', 'rm -rf ./out\u2067', 'git push\u3164']) {
      const { unmount } = runnable(block(code))
      expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Run command' })).not.toBeInTheDocument()
      unmount()
    }
  })

  it('wraps a block that offers Run, so every character of a long command is on screen; a block that only copies keeps its lines', () => {
    const long = `pnpm ttv --flows "$FLOWS" --out results.json --baseline results/2026-11-baseline.json --runs 5 --report docs/time-to-value.md`
    runnable(`${block(long, 'bash')}\n\n${block('const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0)', 'ts')}`)
    expect(screen.getByRole('button', { name: 'Run command' })).toBeInTheDocument()
    expect(screen.getByLabelText('bash code').className).toMatch(/wrapped/)
    expect(screen.getByLabelText('ts code').className).not.toMatch(/wrapped/)
  })
})
