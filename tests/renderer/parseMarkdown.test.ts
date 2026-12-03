import { describe, expect, it } from 'vitest'
import { isOpenableHref, parseInline, parseMarkdown } from '../../src/renderer/thread/parseMarkdown'

describe('parseMarkdown', () => {
  it('reads headings, paragraphs, rules and fenced code (an unclosed fence runs to the end)', () => {
    expect(parseMarkdown('# Title\n\nOne line\nnext line\n\n---\n\n```ts\nconst a = 1\n\n**not bold**\n```\n\n```\nopen')).toEqual([
      { t: 'h', level: 1, c: [{ t: 'text', v: 'Title' }] },
      { t: 'p', c: [{ t: 'text', v: 'One line next line' }] },
      { t: 'hr' },
      { t: 'code', lang: 'ts', v: 'const a = 1\n\n**not bold**' },
      { t: 'code', lang: '', v: 'open' },
    ])
  })

  it('reads bullet and numbered lists, nested lists, and items that run over lines', () => {
    const blocks = parseMarkdown('Steps:\n1. first\n2. second\n   - nested a\n   - nested b\n3. third\n\n- one\n  more\n- two')
    expect(blocks[0]).toEqual({ t: 'p', c: [{ t: 'text', v: 'Steps:' }] })
    expect(blocks[1]).toMatchObject({ t: 'list', ordered: true, start: 1 })
    const ordered = blocks[1] as Extract<(typeof blocks)[number], { t: 'list' }>
    expect(ordered.items).toHaveLength(3)
    expect(ordered.items[1]).toEqual([
      { t: 'p', c: [{ t: 'text', v: 'second' }] },
      { t: 'list', ordered: false, start: 1, items: [[{ t: 'p', c: [{ t: 'text', v: 'nested a' }] }], [{ t: 'p', c: [{ t: 'text', v: 'nested b' }] }]] },
    ])
    expect(blocks[2]).toEqual({
      t: 'list',
      ordered: false,
      start: 1,
      items: [[{ t: 'p', c: [{ t: 'text', v: 'one more' }] }], [{ t: 'p', c: [{ t: 'text', v: 'two' }] }]],
    })
  })

  it('keeps a list going across blank lines between items, and starts a numbered list where it starts', () => {
    const [list] = parseMarkdown('3. a\n\n4. b')
    expect(list).toMatchObject({ t: 'list', ordered: true, start: 3 })
    expect((list as { items: unknown[] }).items).toHaveLength(2)
  })

  it('reads block quotes and tables with alignment', () => {
    expect(parseMarkdown('> quoted **bit**\n> more')).toEqual([
      { t: 'quote', c: [{ t: 'p', c: [{ t: 'text', v: 'quoted ' }, { t: 'strong', c: [{ t: 'text', v: 'bit' }] }, { t: 'text', v: ' more' }] }] },
    ])
    expect(parseMarkdown('| Tier | Price |\n|:-----|------:|\n| Pro | `$20` |\n| a \\| b |')).toEqual([
      {
        t: 'table',
        align: ['left', 'right'],
        head: [[{ t: 'text', v: 'Tier' }], [{ t: 'text', v: 'Price' }]],
        rows: [
          [[{ t: 'text', v: 'Pro' }], [{ t: 'code', v: '$20' }]],
          [[{ t: 'text', v: 'a | b' }], []],
        ],
      },
    ])
  })
})

it('reads a pipe line before a rule as text, not a table', () => {
  expect(parseMarkdown('Options: fast | safe\n---')).toEqual([{ t: 'p', c: [{ t: 'text', v: 'Options: fast | safe' }] }, { t: 'hr' }])
})

describe('parseInline', () => {
  it('reads bold, italic, strikethrough and code spans, and leaves snake_case and lone stars alone', () => {
    expect(parseInline('**Bold** and *it* and _em_ ~~gone~~ `a*b*c` snake_case_name 2 * 3 * 4')).toEqual([
      { t: 'strong', c: [{ t: 'text', v: 'Bold' }] },
      { t: 'text', v: ' and ' },
      { t: 'em', c: [{ t: 'text', v: 'it' }] },
      { t: 'text', v: ' and ' },
      { t: 'em', c: [{ t: 'text', v: 'em' }] },
      { t: 'text', v: ' ' },
      { t: 'del', c: [{ t: 'text', v: 'gone' }] },
      { t: 'text', v: ' ' },
      { t: 'code', v: 'a*b*c' },
      { t: 'text', v: ' snake_case_name 2 * 3 * 4' },
    ])
  })

  it('nests emphasis and reads bold that holds a colon', () => {
    expect(parseInline('**Reading:** Orbit *reads **files** here*')).toEqual([
      { t: 'strong', c: [{ t: 'text', v: 'Reading:' }] },
      { t: 'text', v: ' Orbit ' },
      { t: 'em', c: [{ t: 'text', v: 'reads ' }, { t: 'strong', c: [{ t: 'text', v: 'files' }] }, { t: 'text', v: ' here' }] },
    ])
  })

  it('reads links, autolinks and bare URLs without the sentence punctuation after them', () => {
    expect(parseInline('See [the **docs**](https://ex.com/a_(b) "t"), <https://ex.org> or https://ex.net/x.')).toEqual([
      { t: 'text', v: 'See ' },
      { t: 'link', href: 'https://ex.com/a_(b)', c: [{ t: 'text', v: 'the ' }, { t: 'strong', c: [{ t: 'text', v: 'docs' }] }] },
      { t: 'text', v: ', ' },
      { t: 'link', href: 'https://ex.org', c: [{ t: 'text', v: 'https://ex.org' }] },
      { t: 'text', v: ' or ' },
      { t: 'link', href: 'https://ex.net/x', c: [{ t: 'text', v: 'https://ex.net/x' }] },
      { t: 'text', v: '.' },
    ])
  })

  it('never nests a link in a link, and trims a bare URL of the sentence around it', () => {
    expect(parseInline('[https://ex.com/a](https://ex.com/a)')).toEqual([
      { t: 'link', href: 'https://ex.com/a', c: [{ t: 'text', v: 'https://ex.com/a' }] },
    ])
    expect(parseInline('(docs at https://ex.com/guide.)')).toEqual([
      { t: 'text', v: '(docs at ' },
      { t: 'link', href: 'https://ex.com/guide', c: [{ t: 'text', v: 'https://ex.com/guide' }] },
      { t: 'text', v: '.)' },
    ])
  })

  it('reads escapes and hard breaks, and never turns HTML into anything but text', () => {
    expect(parseInline('\\*not em\\* line  \nnext\\\nlast <b>x</b>')).toEqual([
      { t: 'text', v: '*not em* line' },
      { t: 'br' },
      { t: 'text', v: 'next' },
      { t: 'br' },
      { t: 'text', v: 'last <b>x</b>' },
    ])
  })

  it('reads a Codex file citation as a link to the file, with its cited sheet and range', () => {
    expect(
      parseInline(
        'Growth is negative in :codex-file-citation{path="/abs/My Book.xlsx" purpose="source" artifact_kind="workbook" sheet="Revenue Model" range="C27"}.',
      ),
    ).toEqual([
      { t: 'text', v: 'Growth is negative in ' },
      { t: 'link', href: '/abs/My Book.xlsx', c: [{ t: 'code', v: 'My Book.xlsx · Revenue Model C27' }] },
      { t: 'text', v: '.' },
    ])
    // A quote inside a value is escaped.
    expect(parseInline(':codex-file-citation{path="/out/My \\"Q3\\" plan.xlsx"}')).toEqual([
      { t: 'link', href: '/out/My "Q3" plan.xlsx', c: [{ t: 'code', v: 'My "Q3" plan.xlsx' }] },
    ])
    // Other backslashes stay, as in a Windows path.
    expect(parseInline(':codex-file-citation{path="C:\\repo\\a.ts"}')).toEqual([
      { t: 'link', href: 'C:\\repo\\a.ts', c: [{ t: 'code', v: 'a.ts' }] },
    ])
    // A folder's trailing slash is not its name.
    expect(parseInline(':codex-file-citation{path="/repo/outputs/" purpose="output"}')).toEqual([
      { t: 'link', href: '/repo/outputs/', c: [{ t: 'code', v: 'outputs' }] },
    ])
    // Without a path, or not closed yet while it streams, it stays as written; a lone colon is just text.
    expect(parseInline(':codex-file-citation{purpose="output"} and :codex-file-citation{path="/a.md"')).toEqual([
      { t: 'text', v: ':codex-file-citation{purpose="output"} and :codex-file-citation{path="/a.md"' },
    ])
    // A cited web page is named by its host; inside a link's label a citation is the name alone, never a nested link.
    expect(parseInline(':codex-file-citation{path="https://docs.google.com/document/d/1Gk/edit?usp=drivesdk" purpose="output"}')).toEqual([
      { t: 'link', href: 'https://docs.google.com/document/d/1Gk/edit?usp=drivesdk', c: [{ t: 'code', v: 'docs.google.com' }] },
    ])
    expect(parseInline('[see :codex-file-citation{path="/a.md"}](https://ex.com)')).toEqual([
      { t: 'link', href: 'https://ex.com', c: [{ t: 'text', v: 'see ' }, { t: 'code', v: 'a.md', title: '/a.md' }] },
    ])
    expect(parseInline('`:codex-file-citation{path="/a.md"}` time: 3:00')).toEqual([
      { t: 'code', v: ':codex-file-citation{path="/a.md"}' },
      { t: 'text', v: ' time: 3:00' },
    ])
  })
})

describe('isOpenableHref', () => {
  it('opens web and file links, a relative one only with a folder, and leaves other schemes and anchors as text', () => {
    for (const href of ['https://ex.com', 'http://ex.com/a', 'http://localhost:3000', 'https://h:8443', '/Users/chad/a.md', '~/a.md', 'file:///a.md', 'file:///a.ts:12']) {
      expect(isOpenableHref(href, false), href).toBe(true)
    }
    expect(isOpenableHref('src/a.ts#L3', true)).toBe(true)
    expect(isOpenableHref('src/a.ts#L3', false)).toBe(false)
    // A bare file at a line is not a `README.md:` scheme.
    expect(isOpenableHref('README.md:12', true)).toBe(true)
    expect(isOpenableHref('README.md:12', false)).toBe(false)
    expect(isOpenableHref('README.md:12-20', true)).toBe(true)
    expect(isOpenableHref('a.ts:L12', true)).toBe(true)
    for (const href of ['mailto:a@b.co', 'javascript:alert(1)', 'javascript:alert(1):1', 'vscode://file/a', 'tel:12', '#top', ' #top', '', ' ']) {
      expect(isOpenableHref(href, true), href).toBe(false)
    }
  })
})

describe('Codex directives', () => {
  it("shows a directive line's title and body as lines of the message and drops the rest of its markup", () => {
    expect(parseMarkdown('::browser-complete{title="Opened draft in Chrome"}\n\nThe article is open.')).toEqual([
      { t: 'p', c: [{ t: 'text', v: 'Opened draft in Chrome' }] },
      { t: 'p', c: [{ t: 'text', v: 'The article is open.' }] },
    ])
    // One without a title shows nothing; one right under a paragraph line still ends it.
    expect(parseMarkdown('Done.\n::created-thread{threadId="t1"}\n::code-comment{title="[P2] Off-by-one" body="x\\nuse `f()` in [a](src/a.ts)" start=10 end=11}')).toEqual([
      { t: 'p', c: [{ t: 'text', v: 'Done.' }] },
      { t: 'p', c: [{ t: 'text', v: '[P2] Off-by-one' }] },
      {
        t: 'p',
        c: [
          { t: 'text', v: 'x use ' },
          { t: 'code', v: 'f()' },
          { t: 'text', v: ' in ' },
          { t: 'link', href: 'src/a.ts', c: [{ t: 'text', v: 'a' }] },
        ],
      },
    ])
  })

  it('leaves a directive inside a sentence, in code, or still streaming as written', () => {
    expect(parseMarkdown('Use ::x{title="a"} here')).toEqual([{ t: 'p', c: [{ t: 'text', v: 'Use ::x{title="a"} here' }] }])
    expect(parseMarkdown('::browser-complete{title="Opened dr')).toEqual([{ t: 'p', c: [{ t: 'text', v: '::browser-complete{title="Opened dr' }] }])
    expect(parseMarkdown('```\n::x{title="a"}\n```')).toEqual([{ t: 'code', lang: '', v: '::x{title="a"}' }])
  })
})
