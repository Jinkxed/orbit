import { describe, expect, it } from 'vitest'
import { isOpenableHref, parseInline, parseMarkdown } from '../../src/shared/parseMarkdown'
import type { Block } from '../../src/shared/parseMarkdown'

describe('parseMarkdown', () => {
  it('can bound the block tree for a mobile snapshot without changing the default parser', () => {
    const markdown = '> '.repeat(100) + 'quote'
    expect(parseMarkdown(markdown, 1)).toEqual([
      { t: 'quote', c: [{ t: 'p', c: [{ t: 'text', v: '> '.repeat(99) + 'quote' }] }] },
    ])
    expect(parseMarkdown(markdown)).toMatchObject([{ t: 'quote', c: [{ t: 'quote' }] }])
  })

  it('preserves inner whitespace and literal hashes while trimming a closing heading marker', () => {
    const title = 'Start' + ' '.repeat(12_000) + 'end#'
    expect(parseMarkdown('## ' + title + '    ###  \n# ###')).toEqual([
      { t: 'h', level: 2, c: [{ t: 'text', v: title }] },
      { t: 'h', level: 1, c: [{ t: 'text', v: '###' }] },
    ])
  })

  it('recognizes a Unicode space before closing hashes without accepting a multiline title', () => {
    expect(parseMarkdown('intro\n# Title\u2028 ##\n# Other\u2029text')).toEqual([
      { t: 'p', c: [{ t: 'text', v: 'intro' }] },
      { t: 'h', level: 1, c: [{ t: 'text', v: 'Title' }] },
      { t: 'p', c: [{ t: 'text', v: '# Other\u2029text' }] },
    ])
  })

  it('reads headings, paragraphs, rules and fenced code (an unclosed fence runs to the end)', () => {
    expect(parseMarkdown('# Title\n\nOne line\nnext line\n\n---\n\n```ts\nconst a = 1\n\n**not bold**\n```\n\n```\nopen')).toEqual([
      { t: 'h', level: 1, c: [{ t: 'text', v: 'Title' }] },
      { t: 'p', c: [{ t: 'text', v: 'One line next line' }] },
      { t: 'hr' },
      { t: 'code', lang: 'ts', v: 'const a = 1\n\n**not bold**' },
      { t: 'code', lang: '', v: 'open' },
    ])
  })

  it('reads the first fence info token and leaves a fence with backticks in its info as prose', () => {
    expect(parseMarkdown('~~~~  js extra\nexample()\n~~~~\n\n~~~js `literal`')).toEqual([
      { t: 'code', lang: 'js', v: 'example()' },
      { t: 'p', c: [{ t: 'text', v: '~~~js ' }, { t: 'code', v: 'literal' }] },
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

  it('allows Unicode whitespace in the list separator and leaves a line separator inside item text as prose', () => {
    expect(parseMarkdown('- \u2028first\n\n- x\u2028y')).toEqual([
      { t: 'list', ordered: false, start: 1, items: [[{ t: 'p', c: [{ t: 'text', v: 'first' }] }]] },
      { t: 'p', c: [{ t: 'text', v: '- x\u2028y' }] },
    ])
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
    expect(parseInline('_https://ex.com/guide_')).toEqual([
      { t: 'em', c: [{ t: 'link', href: 'https://ex.com/guide', c: [{ t: 'text', v: 'https://ex.com/guide' }] }] },
    ])
    expect(parseInline('(docs at https://ex.com/guide.)')).toEqual([
      { t: 'text', v: '(docs at ' },
      { t: 'link', href: 'https://ex.com/guide', c: [{ t: 'text', v: 'https://ex.com/guide' }] },
      { t: 'text', v: '.)' },
    ])
  })

  it.each([
    'https://ex.com/guide_',
    'file:///Users/example/notes_',
    'orbit://session/claude/session_',
    'orbit://meeting/local-meeting__',
  ])('keeps trailing underscores in the bare link %s', (href) => {
    const link = { t: 'link', href, c: [{ t: 'text', v: href }] }
    expect(parseInline(href)).toEqual([link])
    expect(parseInline('(See ' + href + '.)')).toEqual([
      { t: 'text', v: '(See ' }, link, { t: 'text', v: '.)' },
    ])
  })

  it('links a bare or bracketed file: URL like a web one, bold around it or not', () => {
    const url = 'file:///Users/example/orbit/scratch-icon/concepts.html'
    const link = { t: 'link', href: url, c: [{ t: 'text', v: url }] }
    expect(parseInline(`Open ${url}.`)).toEqual([{ t: 'text', v: 'Open ' }, link, { t: 'text', v: '.' }])
    expect(parseInline(`**${url}**`)).toEqual([{ t: 'strong', c: [link] }])
    expect(parseInline(`<${url}>`)).toEqual([link])
    expect(parseInline('FILE://localhost/a.md')).toEqual([{ t: 'link', href: 'FILE://localhost/a.md', c: [{ t: 'text', v: 'FILE://localhost/a.md' }] }])
    // Inside a word, or a scheme that only ends in "file", it is text.
    expect(parseInline('xfile:///a.md and profile://x')).toEqual([{ t: 'text', v: 'xfile:///a.md and profile://x' }])
    expect(parseInline('the file: field')).toEqual([{ t: 'text', v: 'the file: field' }])
  })

  it("links a session's orbit:// link bare, bracketed or in code", () => {
    const url = 'orbit://session/claude/00000002-0000-4000-8000-000000000001'
    const link = { t: 'link', href: url, c: [{ t: 'text', v: url }] }
    expect(parseInline(`It's running now: ${url}. It will:`)).toEqual([{ t: 'text', v: "It's running now: " }, link, { t: 'text', v: '. It will:' }])
    expect(parseInline(`<${url}>`)).toEqual([link])
    expect(parseInline(`see \`${url}\``)).toEqual([{ t: 'text', v: 'see ' }, link])
    expect(parseInline(`[the fork](${url})`)).toEqual([{ t: 'link', href: url, c: [{ t: 'text', v: 'the fork' }] }])
    // Code that is not a session link stays code; inside a link's words nothing links again.
    expect(parseInline('`orbit://settings`')).toEqual([{ t: 'code', v: 'orbit://settings' }])
    expect(parseInline(`[\`${url}\`](https://ex.com)`)).toEqual([{ t: 'link', href: 'https://ex.com', c: [{ t: 'code', v: url }] }])
    // Inside a word it is text, and so is bare orbit:// text that names no session (a placeholder, another page).
    expect(parseInline(`xorbit://session/claude/abc`)).toEqual([{ t: 'text', v: 'xorbit://session/claude/abc' }])
    for (const v of ['see orbit://settings now', 'like orbit://session/claude/<id>', 'at <orbit://settings>']) expect(parseInline(v), v).toEqual([{ t: 'text', v }])
  })

  it('recognizes a desktop object link in the same inline forms and keeps unsupported URLs inert', () => {
    const href = 'orbit://meeting/local-meeting'
    const node = { t: 'link', href, c: [{ t: 'text', v: href }] }
    for (const input of [href, '<' + href + '>', '`' + href + '`']) expect(parseInline(input)).toEqual([node])
    for (const unsupported of ['orbit://project/local-project', 'orbit://unknown/local-object', 'orbit://task/id?extra=1']) {
      expect(parseInline(unsupported)).toEqual([{ t: 'text', v: unsupported }])
      expect(isOpenableHref(unsupported, true)).toBe(false)
    }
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
    for (const href of ['https://ex.com', 'http://ex.com/a', 'http://localhost:3000', 'https://h:8443', '/Users/example/a.md', '~/a.md', 'file:///a.md', 'file:///a.ts:12', 'file:///a.ts#L12', 'file://localhost/a.md']) {
      expect(isOpenableHref(href, false), href).toBe(true)
    }
    // A file on another host is one main cannot open, so it shows as text, bare or as a Markdown link.
    for (const href of ['file://server/share/a.md', 'file://~/notes.md', 'FILE://evil.example/a.md']) {
      expect(isOpenableHref(href, true), href).toBe(false)
    }
    expect(isOpenableHref('src/a.ts#L3', true)).toBe(true)
    expect(isOpenableHref('src/a.ts#L3', false)).toBe(false)
    // A bare file at a line is not a `README.md:` scheme.
    expect(isOpenableHref('README.md:12', true)).toBe(true)
    expect(isOpenableHref('README.md:12', false)).toBe(false)
    expect(isOpenableHref('README.md:12-20', true)).toBe(true)
    expect(isOpenableHref('a.ts:L12', true)).toBe(true)
    for (const href of ['orbit://session/claude/00000002-0000', 'orbit://session/gemini/abc_1']) expect(isOpenableHref(href, false), href).toBe(true)
    // An orbit:// link to anything but a session Orbit can name is text.
    for (const href of ['orbit://settings', 'orbit://session/cursor/abc', 'orbit://session/claude/a/b', 'orbit://session/claude/abc?x=1', 'orbit://session/claude/a%20b']) {
      expect(isOpenableHref(href, true), href).toBe(false)
    }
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

describe('collapsible blocks', () => {
  const text = (v: string) => ({ t: 'text', v })
  const para = (v: string) => ({ t: 'p', c: [text(v)] })
  const item = (v: string) => [para(v)]

  it('reads <details> with its <summary> as a closed block whose body is Markdown', () => {
    expect(parseMarkdown('<details><summary>Rulings I made, in order</summary>\n\n1. First **item**\n2. Second item\n</details>\n\nAfter.')).toEqual([
      {
        t: 'details',
        open: false,
        summary: [text('Rulings I made, in order')],
        c: [{ t: 'list', ordered: true, start: 1, items: [[{ t: 'p', c: [text('First '), { t: 'strong', c: [text('item')] }] }], item('Second item')] }],
      },
      para('After.'),
    ])
  })

  it('keeps nested lists inside the body, and reads a summary on its own line with inline Markdown', () => {
    const [details] = parseMarkdown('<details>\n<summary>The `plan`</summary>\n\n- one\n  - one a\n  - one b\n- two\n\n</details>')
    expect(details).toEqual({
      t: 'details',
      open: false,
      summary: [text('The '), { t: 'code', v: 'plan' }],
      c: [
        {
          t: 'list',
          ordered: false,
          start: 1,
          items: [[para('one'), { t: 'list', ordered: false, start: 1, items: [item('one a'), item('one b')] }], item('two')],
        },
      ],
    })
  })

  it('opens with the open attribute, and leaves a block without a summary an empty one', () => {
    expect(parseMarkdown('<details open>\n<summary>Shown</summary>\n\nBody\n</details>')).toEqual([{ t: 'details', open: true, summary: [text('Shown')], c: [para('Body')] }])
    expect(parseMarkdown('<DETAILS OPEN="">\nBody\n</DETAILS>')).toEqual([{ t: 'details', open: true, summary: [], c: [para('Body')] }])
    expect(parseMarkdown('<details><summary>S</summary>Body</details>')).toEqual([{ t: 'details', open: false, summary: [text('S')], c: [para('Body')] }])
  })

  it('nests, ends a paragraph above it, and is not closed by a </details> inside fenced code', () => {
    expect(parseMarkdown('Intro\n<details><summary>Outer</summary>\n\n<details><summary>Inner</summary>\nDeep\n</details>\n\n```html\n</details>\n```\n</details>')).toEqual([
      para('Intro'),
      {
        t: 'details',
        open: false,
        summary: [text('Outer')],
        c: [
          { t: 'details', open: false, summary: [text('Inner')], c: [para('Deep')] },
          { t: 'code', lang: 'html', v: '</details>' },
        ],
      },
    ])
  })

  it('closes only on a </details> line at its own level, as it opens', () => {
    // A nested block deep in a sublist opens and closes inside the item; quoted and in-sentence tags close nothing.
    const [outer, ...rest] = parseMarkdown(
      '<details><summary>Outer</summary>\n\n- step\n  - sub\n\n    <details><summary>Inner</summary>\n    x\n    </details>\n- two\n\n> </details>\n\nTo close one, end with </details>\n</details>\n\nAfter',
    )
    expect(rest).toEqual([para('After')])
    expect(outer).toMatchObject({ t: 'details', summary: [text('Outer')] })
    const [list, quote, sentence] = (outer as Extract<(typeof rest)[number], { t: 'details' }>).c
    expect(list).toMatchObject({ t: 'list', items: [[para('step'), { t: 'list' }], [para('two')]] })
    const sub = (list as { items: unknown[][] }).items[0]![1] as { items: unknown[][] }
    expect(sub.items[0]).toEqual([para('sub'), { t: 'details', open: false, summary: [text('Inner')], c: [para('x')] }])
    expect(quote).toEqual({ t: 'quote', c: [para('</details>')] })
    expect(sentence).toEqual(para('To close one, end with </details>'))
  })

  it('nests a one-line block', () => {
    expect(parseMarkdown('<details><summary>Outer</summary>\n\n<details><summary>Inner</summary>x</details>\n</details>\n\nAfter')).toEqual([
      { t: 'details', open: false, summary: [text('Outer')], c: [{ t: 'details', open: false, summary: [text('Inner')], c: [para('x')] }] },
      para('After'),
    ])
  })

  it('counts only nested blocks that close, and sees fences inside a list item', () => {
    // A sentence that starts with the tag opens nothing.
    expect(parseMarkdown('<details><summary>S</summary>\n\n<details> blocks fold content.\n\nmore\n</details>')).toEqual([
      { t: 'details', open: false, summary: [text('S')], c: [para('<details> blocks fold content.'), para('more')] },
    ])
    // Tags inside a list item pair inside it, and a </details> in an item's fenced code closes nothing.
    const [block, ...rest] = parseMarkdown(
      '<details>\n<summary>Outer</summary>\n\n- ```html\n  </details>\n  ```\n- <details><summary>Inner</summary>\n  inner body\n  </details>\n- open\n  <details>\n- an item fence\n  ```js\n  foo\n\n</details>\n\nAfter',
    )
    expect(rest).toEqual([para('After')])
    expect(block).toEqual({
      t: 'details',
      open: false,
      summary: [text('Outer')],
      c: [
        {
          t: 'list',
          ordered: false,
          start: 1,
          items: [
            [{ t: 'code', lang: 'html', v: '</details>' }],
            [{ t: 'details', open: false, summary: [text('Inner')], c: [para('inner body')] }],
            [para('open'), para('<details>')],
            [para('an item fence'), { t: 'code', lang: 'js', v: 'foo' }],
          ],
        },
      ],
    })
  })

  it('reads a summary only when it closes before a blank line', () => {
    expect(parseMarkdown('<details>\n<summary>Outer\n\nbody\n\n<details><summary>Inner</summary>\ny\n</details>\n</details>')).toEqual([
      {
        t: 'details',
        open: false,
        summary: [],
        c: [para('<summary>Outer'), para('body'), { t: 'details', open: false, summary: [text('Inner')], c: [para('y')] }],
      },
    ])
  })

  it('reads thousands of unclosed openers as text in linear time', () => {
    const kinds = (blocks: { t: string }[]) => new Set(blocks.map((b) => b.t))
    const openers = Array.from({ length: 2000 }, () => '<details>').join('\n')
    const withFences = Array.from({ length: 2000 }, (_, k) => (k % 2 ? '```' : '<details>')).join('\n')
    const unclosedSummaries = '<details><summary>x\n</details>\n'.repeat(2000)
    const unclosedNextLine = '<details>\n<summary>x\n</details>\n'.repeat(2000)
    const oneLineNest = `${'<details><summary>a</summary>'.repeat(2000)}x${'</details>'.repeat(2000)}`
    for (const source of [openers, withFences, `${openers}\n</details>`.replace('<details>', 'Intro'), unclosedSummaries, unclosedNextLine, oneLineNest]) {
      // The fastest of three, so one pause on a shared machine does not decide it.
      let fastest = Infinity
      for (let run = 0; run < 3; run++) {
        const started = performance.now()
        parseMarkdown(source)
        fastest = Math.min(fastest, performance.now() - started)
      }
      expect(fastest).toBeLessThan(100)
    }
    expect(kinds(parseMarkdown(openers))).toEqual(new Set(['p']))
    expect(kinds(parseMarkdown(withFences))).toEqual(new Set(['p', 'code']))
  })

  it('nests at most 16 deep; a deeper opening tag reads as text', () => {
    const depth = (blocks: Block[]): number => Math.max(0, ...blocks.map((b) => (b.t === 'details' ? 1 + depth(b.c) : 0)))
    const nested = (n: number) => `${'<details>\n'.repeat(n)}core\n${'</details>\n'.repeat(n)}`
    expect(depth(parseMarkdown(nested(16)))).toBe(16)
    const deep = parseMarkdown(nested(40))
    expect(depth(deep)).toBe(16)
    expect(JSON.stringify(deep)).toContain('<details>')
    // Each closing tag past the cap reads as text with its opening one, so the nesting still matches what was written.
    const capped = parseMarkdown(nested(17))
    expect(capped).toHaveLength(1)
    let inner = capped[0] as Extract<Block, { t: 'details' }>
    while (inner.c[0]?.t === 'details') inner = inner.c[0]
    expect(inner.c).toEqual([{ t: 'p', c: [{ t: 'text', v: '<details> core' }] }, { t: 'p', c: [{ t: 'text', v: '</details>' }] }])
    // A line of one-line blocks nests no deeper, and never overflows the stack.
    const oneLine = parseMarkdown(`${'<details><summary>a</summary>'.repeat(20000)}x${'</details>'.repeat(20000)}`)
    expect(depth(oneLine)).toBe(16)
  })

  it("reads GitHub's multi-line summary", () => {
    expect(parseMarkdown('<details>\n<summary>\nThe **title**\n</summary>\n\nBody\n</details>')).toEqual([
      { t: 'details', open: false, summary: [text('The '), { t: 'strong', c: [text('title')] }], c: [para('Body')] },
    ])
  })

  it('shows an unclosed block as text, so a streaming one never swallows the rest of the message', () => {
    expect(parseMarkdown('<details><summary>Rulings</summary>\n\n1. First\n2. Sec')).toEqual([
      para('<details><summary>Rulings</summary>'),
      { t: 'list', ordered: true, start: 1, items: [item('First'), item('Sec')] },
    ])
  })

  it('reads any other attribute, and stray tags, as text', () => {
    // A stray closing tag still ends a paragraph, as an HTML block does in CommonMark.
    expect(parseMarkdown('<details onclick="x()"><summary>S</summary>\nBody\n</details>')).toEqual([
      para('<details onclick="x()"><summary>S</summary> Body'),
      para('</details>'),
    ])
    expect(parseMarkdown('<summary>S</summary>\n\n</details>')).toEqual([para('<summary>S</summary>'), para('</details>')])
  })
})
