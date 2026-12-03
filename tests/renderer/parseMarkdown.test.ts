import { describe, expect, it } from 'vitest'
import { parseInline, parseMarkdown } from '../../src/renderer/thread/parseMarkdown'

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

  it('reads a Codex file citation as the file, with its cited sheet and range', () => {
    expect(
      parseInline(
        'Growth is negative in :codex-file-citation{path="/abs/My Book.xlsx" purpose="source" artifact_kind="workbook" sheet="Revenue Model" range="C27"}.',
      ),
    ).toEqual([
      { t: 'text', v: 'Growth is negative in ' },
      { t: 'code', v: 'My Book.xlsx · Revenue Model C27', title: '/abs/My Book.xlsx' },
      { t: 'text', v: '.' },
    ])
    // A quote inside a value is escaped.
    expect(parseInline(':codex-file-citation{path="/out/My \\"Q3\\" plan.xlsx"}')).toEqual([
      { t: 'code', v: 'My "Q3" plan.xlsx', title: '/out/My "Q3" plan.xlsx' },
    ])
    // Other backslashes stay, as in a Windows path.
    expect(parseInline(':codex-file-citation{path="C:\\repo\\a.ts"}')).toEqual([{ t: 'code', v: 'a.ts', title: 'C:\\repo\\a.ts' }])
    // A folder's trailing slash is not its name.
    expect(parseInline(':codex-file-citation{path="/repo/outputs/" purpose="output"}')).toEqual([
      { t: 'code', v: 'outputs', title: '/repo/outputs/' },
    ])
    // Without a path, or not closed yet while it streams, it stays as written; a lone colon is just text.
    expect(parseInline(':codex-file-citation{purpose="output"} and :codex-file-citation{path="/a.md"')).toEqual([
      { t: 'text', v: ':codex-file-citation{purpose="output"} and :codex-file-citation{path="/a.md"' },
    ])
    expect(parseInline('`:codex-file-citation{path="/a.md"}` time: 3:00')).toEqual([
      { t: 'code', v: ':codex-file-citation{path="/a.md"}' },
      { t: 'text', v: ' time: 3:00' },
    ])
  })
})

