import { act, render } from '@testing-library/react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ComposerMarkdown, composerMarkdown, listLineBreak } from '../../src/renderer/composer/composerMarkdown'
import { ComposerDecorations, visibleMarkdown } from '../../src/renderer/composer/ComposerDecorations'
import * as inlineMarkdown from '../../src/shared/parseMarkdown'

it('recognizes the composer block markers with the same spellings as the thread', () => {
  expect(composerMarkdown('```')).toEqual([{ kind: 'code', text: '```' }])
  expect(composerMarkdown('>\n>example\n > \n## \n- \n+ \n* \n12. \n13) \n- - -')).toEqual([
    { kind: 'quote', text: '>\n>example\n > ' },
    { kind: 'heading', text: '## ' },
    { kind: undefined, text: '- \n+ \n* \n12. \n13) ' },
    { kind: 'rule', text: '- - -' },
  ])
})

it('leaves incomplete, escaped and inline markers as source text', () => {
  const plain = ['``', '#', '1.', '-', '\\> example', '  \\```', 'Try ``` or a > b here', '```inline```', '    ```'].join('\n')
  expect(composerMarkdown(plain)).toBeNull()
})

it.each(['- ```js', '10) ```js', '- Steps\n  ```js', '- \n  ```js'])('closes a fence opened within an item (%s)', (opener) => {
  const body = '  example()\n\n  > literal\n  ```'
  const source = `${opener}\n${body}\n\n# Outside\nMore prose`
  const runs = composerMarkdown(source)!
  expect(runs.map(({ text }) => text).join('\n')).toBe(source)
  expect(runs.filter(({ kind }) => kind === 'code')).toEqual([
    { kind: 'code', text: `${opener.split('\n').at(-1)}\n${body}` },
  ])
  expect(runs.slice(-2)).toEqual([{ kind: 'heading', text: '# Outside' }, { kind: undefined, text: 'More prose' }])
})

it('ends an unclosed item fence when editing moves back to the outer block', () => {
  const code = '- ```\n  example()'
  expect(composerMarkdown(`${code}\n\nOutside\n>quote`)).toEqual([
    { kind: 'code', text: code },
    { kind: undefined, text: '\nOutside' },
    { kind: 'quote', text: '>quote' },
  ])
})

it('keeps a parent list active after a sublist so its open fence stops at an outside heading', () => {
  expect(composerMarkdown('- Parent\n  - Child\n\n  ```js\n  example()\n# Outside')).toEqual([
    { kind: undefined, text: '- Parent\n  - Child\n' },
    { kind: 'code', text: '  ```js\n  example()' },
    { kind: 'heading', text: '# Outside' },
  ])
})

it('allows parent text after an empty child item and closes its fence at the next outer block', () => {
  const runs = composerMarkdown('- Parent\n  - \nplain\n  ```js\n  example()\n# Outside')
  expect(runs?.slice(-2)).toEqual([
    { kind: 'code', text: '  ```js\n  example()' },
    { kind: 'heading', text: '# Outside' },
  ])
})

it('gives adjacent fences separate blocks', () => {
  const block = '```\nexample()\n```'
  expect(composerMarkdown(block + '\n' + block)).toEqual([
    { kind: 'code', text: block },
    { kind: 'code', text: block },
  ])
})

it('keeps a lazy list continuation in the fence until its indented close', () => {
  const code = '- ```js\nexample()\n  ```'
  expect(composerMarkdown(`${code}\n# Outside`)).toEqual([
    { kind: 'code', text: code },
    { kind: 'heading', text: '# Outside' },
  ])
})

it('keeps adjacent headings and rules in separate decoration runs', () => {
  expect(composerMarkdown('# One\n# Two\n---\n***')).toEqual([
    { kind: 'heading', text: '# One' },
    { kind: 'heading', text: '# Two' },
    { kind: 'rule', text: '---' },
    { kind: 'rule', text: '***' },
  ])
})

it('rejects long lines with invalid fence info and list text without losing the next marker', () => {
  const invalidFence = '```' + 'a'.repeat(10_000) + '`'
  const invalidList = '-' + ' '.repeat(16_000) + 'x\u2028y'
  expect(composerMarkdown(`${invalidFence}\n${invalidList}\n>next`)).toEqual([
    { kind: undefined, text: `${invalidFence}\n${invalidList}` },
    { kind: 'quote', text: '>next' },
  ])
})

it('keeps quoted or listed examples inside a fence literal until a matching close', () => {
  const code = '~~~~text\n\n> example\n# heading\n- item\n```\n~~~\n~~~~'
  expect(composerMarkdown(`Before\n\n${code}\n> Outside\n`)).toEqual([
    { kind: undefined, text: 'Before\n' },
    { kind: 'code', text: code },
    { kind: 'quote', text: '> Outside' },
    { kind: undefined, text: '' },
  ])
})

it('keeps list-only drafts in the plain textarea', () => {
  expect(composerMarkdown('1. Review the outline\n2. next\n- plain\n  + nested')).toBeNull()
})

it('records whole native link tokens and plain labels at line-relative UTF-16 offsets', () => {
  const markdown = new ComposerMarkdown()
  const session = 'orbit://session/codex/synthetic-session'
  const meeting = 'ORBIT://meeting/synthetic-meeting'
  const bare = session
  const angle = '<' + meeting + '>'
  const code = '`' + session + '`'
  const explicit = '[open **this** `draft` \\*](' + meeting + ' "details")'
  const line = '	🔗 (' + bare + '.), ~~*' + angle + '*~~ and ' + code + ' or ' + explicit + '.'

  markdown.sync('Before\r\n' + line)
  const links = markdown.lines[1]!.decoration.links!
  expect(markdown.hasStyles).toBe(true)
  expect(links).toEqual([
    { start: 5, end: 5 + bare.length, href: session },
    { start: line.indexOf(angle), end: line.indexOf(angle) + angle.length, href: meeting },
    { start: line.indexOf(code), end: line.indexOf(code) + code.length, href: session },
    { start: line.indexOf(explicit), end: line.indexOf(explicit) + explicit.length, href: meeting, label: 'open this draft *' },
  ])
  expect(links.map(({ start, end }) => line.slice(start, end))).toEqual([bare, angle, code, explicit])
})

it('leaves invalid destinations, web links and URLs inside ordinary code spans or link labels unstyled', () => {
  const markdown = new ComposerMarkdown()
  const native = 'orbit://site/synthetic-site'
  markdown.sync([
    'https://example.com <https://example.com> [web](https://example.com)',
    'orbit://settings [invalid](orbit://project/synthetic-project) <orbit://task/synthetic-task?query=1>',
    'xorbit://task/synthetic-task ' + native + '/extra',
    '`open ' + native + '` [' + native + '](https://example.com)',
  ].join('\n'))
  expect(markdown.hasStyles).toBe(false)
  expect(markdown.lines.every(({ decoration }) => !decoration.links)).toBe(true)
})

it.each([
  ['- ', '  '],
  ['- - ', '    '],
  ['> > ', '> > '],
  ['> - ', '>   '],
  ['- > ', '  > '],
])('updates link spans around a fence opened with %j and reuses unaffected lines', (opener, indent) => {
  const markdown = new ComposerMarkdown()
  const native = 'orbit://agent/synthetic-agent'
  const body = indent + native + '\r\n'
  const fenced = opener + '```txt\r\n' + body + indent + '```\r\n' + native
  markdown.sync(fenced)
  const outside = markdown.lines.at(-1)!.decoration
  expect(markdown.lines.map(({ decoration }) => decoration.links?.length)).toEqual([undefined, undefined, undefined, 1])

  const prose = fenced.replace('```txt', 'example').replace(indent + '```', indent + 'done')
  expect(markdown.sync(prose)).toBe(3)
  expect(markdown.lines[1]!.decoration.links).toEqual([{ start: indent.length, end: indent.length + native.length, href: native }])
  expect(markdown.lines.at(-1)!.decoration).toBe(outside)

  expect(markdown.sync(fenced)).toBe(3)
  expect(markdown.lines[1]!.decoration.links).toBeUndefined()
  expect(markdown.lines.at(-1)!.decoration).toBe(outside)
})

it('hides draft links inside a matched multiline code span and restores them when the closing backtick is removed', () => {
  const markdown = new ComposerMarkdown()
  const href = 'orbit://task/example'
  const unclosed = '`example\n' + href + '\nend'
  const closed = unclosed + '`'
  markdown.sync(unclosed)
  expect(markdown.lines[1]!.decoration.links?.[0]?.href).toBe(href)

  markdown.sync(closed)
  expect(markdown.lines[1]!.decoration.links).toBeUndefined()
  expect(markdown.hasStyles).toBe(false)

  const changed = closed.replace(href, href + '-edited')
  expect(markdown.sync(changed)).toBe(1)
  expect(markdown.lines[1]!.decoration.links).toBeUndefined()

  markdown.sync(changed.slice(0, -1))
  expect(markdown.lines[1]!.decoration.links?.[0]?.href).toBe(href + '-edited')
})

it('follows quote depth for multiline code and stops at a heading', () => {
  const markdown = new ComposerMarkdown()
  const href = 'orbit://task/example'
  const quote = '> `example\n> ' + href + '\n> end`'
  markdown.sync(quote)
  expect(markdown.lines[1]!.decoration.links).toBeUndefined()
  markdown.sync(quote.slice(0, -1))
  expect(markdown.lines[1]!.decoration.links?.[0]?.href).toBe(href)
  markdown.sync('# `example\n' + href + '\nend`')
  expect(markdown.lines[1]!.decoration.links?.[0]?.href).toBe(href)
})

it.each(['  ', '    '])('keeps multiline code quoted in a list literal with indent %j', indent => {
  const markdown = new ComposerMarkdown()
  markdown.sync('- > `Example\n' + indent + '> orbit://task/demo\n' + indent + '> end`')
  expect(markdown.lines[1]!.decoration.links).toBeUndefined()
})

it('updates the target of a split label without exposing links in its text', () => {
  const markdown = new ComposerMarkdown()
  const prefix = '[Read orbit://task/example\nthe report](orbit://site/'
  for (const site of ['old', 'next']) {
    markdown.sync(prefix + site + ')')
    for (const row of markdown.lines) {
      expect(row.decoration.links?.map(link => link.href)).toEqual(['orbit://site/' + site])
    }
  }
})

it('rechecks quoted list context when an edit changes only the indentation', () => {
  const markdown = new ComposerMarkdown()
  const example = '- > `Example\n    > orbit://task/demo\n    > end`'
  const deeper = example.replace('    > orbit:', '      > orbit:')
  for (const source of [deeper, example, deeper]) {
    markdown.sync(source)
    const fresh = new ComposerMarkdown()
    fresh.sync(source)
    expect(markdown.lines[1]!.decoration.links).toEqual(fresh.lines[1]!.decoration.links)
  }
})

it('does no multiline lookahead for brackets in closed code spans', () => {
  const markdown = new ComposerMarkdown()
  const parse = vi.spyOn(inlineMarkdown, 'parseInline')
  try {
    markdown.sync('Use `items[` then orbit://task/demo\n'.repeat(1000) + '[Report](orbit://task/demo)')
    expect(parse).toHaveBeenCalledTimes(1001)
  } finally {
    parse.mockRestore()
  }
})

it('appends newlines and ticks locally after closed spans', () => {
  const markdown = new ComposerMarkdown()
  const text = 'Use `x` then orbit://task/demo today\n'.repeat(2000)
  markdown.sync(text)
  expect(markdown.sync(text + '`')).toBe(1)
  expect(markdown.sync(text)).toBe(1)
  expect(markdown.sync(text + '\n')).toBe(2)
})

it('edits one trailing word after closed code even in long paragraphs', () => {
  const markdown = new ComposerMarkdown()
  for (const source of [('Use `x` then orbit://task/demo today\n').repeat(2000).trimEnd(),
    '`example\n' + 'orbit://task/demo\n'.repeat(2000) + 'end` today']) {
    markdown.sync(source)
    expect(markdown.sync(source + '!')).toBe(1)
  }
})

it('keeps unmatched backticks from masking links across paragraph breaks', () => {
  const markdown = new ComposerMarkdown()
  const href = 'orbit://task/example'
  markdown.sync('`example\n\n' + href + '\nend`\n\n' + href)
  expect(markdown.lines[2]!.decoration.links?.[0]?.href).toBe(href)
  expect(markdown.lines[5]!.decoration.links?.[0]?.href).toBe(href)
})

it('runs inline parsing only on changed lines that can contain a native link', () => {
  const markdown = new ComposerMarkdown()
  const parse = vi.spyOn(inlineMarkdown, 'parseInline')
  const native = 'orbit://task/synthetic-task'
  const prefix = ('ordinary prose\n' + native + '\n').repeat(1_000)
  const before = prefix + 'tail'
  const after = before + ' ' + native
  try {
    expect(markdown.sync(before)).toBe(2_001)
    expect(parse).toHaveBeenCalledTimes(1_000)
    const unchanged = markdown.lines[1_999]!.decoration
    parse.mockClear()

    expect(markdown.sync(after)).toBe(1)
    expect(parse).toHaveBeenCalledTimes(1)
    expect(markdown.lines[1_999]!.decoration).toBe(unchanged)

    parse.mockClear()
    expect(markdown.sync(before)).toBe(1)
    expect(parse).toHaveBeenCalledTimes(0)
    expect(markdown.lines.at(-1)!.decoration.links).toBeUndefined()
    expect(markdown.hasStyles).toBe(true)
    markdown.sync('ordinary prose')
    expect(markdown.hasStyles).toBe(false)
  } finally {
    parse.mockRestore()
  }
})

it.each([20, 2_000])('reparses one trailing line and paints ten visible rows in a %i-line formatted paste', (count) => {
  const markdown = new ComposerMarkdown()
  const prefix = '# Heading one ...\n> Example two ..\n'.repeat(count / 2) + 'end '
  expect(prefix).toHaveLength(35 * count / 2 + 4)
  expect(markdown.sync(prefix)).toBe(count + 1)
  const unchanged = markdown.lines[count - 2]!.decoration
  const topOfLine = vi.fn((line: number) => line - (count - 10))
  const before = visibleMarkdown(markdown, 10, 1, topOfLine)
  expect(before).toHaveLength(10)
  const edits = 'testing each key while streaming this reply'
  for (let i = 1; i <= edits.length; i++) {
    expect(markdown.sync(prefix + edits.slice(0, i))).toBe(1)
    expect(markdown.lines[count - 2]!.decoration).toBe(unchanged)
    topOfLine.mockClear()
    expect(visibleMarkdown(markdown, 10, 1, topOfLine)).toEqual(before)
    expect(topOfLine.mock.calls.length).toBeLessThanOrEqual(10 + Math.ceil(Math.log2(count + 1)) + 1)
  }
})

it.each(['selection', 'untracked', 'append'] as const)('bounds source comparisons on a 35,004-character draft (%s)', (kind) => {
  const markdown = new ComposerMarkdown()
  const before = '# Heading one ...\n> Example two ..\n'.repeat(1000) + 'end '
  const start = before.length - 2
  const end = start + 1
  const next = kind === 'append' ? before + 'x' : before.slice(0, start) + 'x' + before.slice(end)
  markdown.sync(before)
  const unchanged = markdown.lines[1999]!.decoration
  const prefixSizes: number[] = []
  const suffixSizes: number[] = []
  let units = 0
  const { startsWith, endsWith, charCodeAt } = String.prototype
  const prefix = vi.spyOn(String.prototype, 'startsWith').mockImplementation(function(this: string, search, position) {
    if (this === next) prefixSizes.push(search.length)
    return startsWith.call(this, search, position)
  })
  const suffix = vi.spyOn(String.prototype, 'endsWith').mockImplementation(function(this: string, search, position) {
    if (this === next) suffixSizes.push(search.length)
    return endsWith.call(this, search, position)
  })
  const character = vi.spyOn(String.prototype, 'charCodeAt').mockImplementation(function(this: string, position) {
    if (this === before || this === next) units++
    return charCodeAt.call(this, position)
  })
  let parsed: number
  try {
    parsed = markdown.sync(next, kind === 'selection' ? { before, after: next, start, end } : undefined)
  } finally {
    character.mockRestore()
    suffix.mockRestore()
    prefix.mockRestore()
  }
  expect(parsed).toBe(1)
  expect(markdown.lines[1999]!.decoration).toBe(unchanged)
  expect(prefixSizes).toEqual(kind === 'untracked' ? [] : [kind === 'append' ? 35_004 : 35_002])
  expect(suffixSizes).toEqual(kind === 'selection' ? [1] : [])
  expect(units).toBe(kind === 'untracked' ? 2 * 35_004 : 0)
})

it('validates captured selection edges and preserves mixed line breaks through an edit and undo', () => {
  const markdown = new ComposerMarkdown()
  const before = '# Heading\r> Quote\r\n> Another\n---'
  const start = before.indexOf('>')
  const withCRLF = before.slice(0, start) + '\n' + before.slice(start)
  markdown.sync(before)
  markdown.sync(withCRLF, { before, after: withCRLF, start, end: start })
  expect(markdown.runs()).toEqual(composerMarkdown(withCRLF))
  markdown.sync(before)
  expect(markdown.runs()).toEqual(composerMarkdown(before))

  const earlier = before.replace('# Heading', 'A heading').replace('Another', 'Changed')
  markdown.sync(earlier, { before, after: earlier, start: before.indexOf('Another'), end: before.indexOf('Another') + 7 })
  expect(markdown.runs()).toEqual(composerMarkdown(earlier))
})

it('pairs ordinary textarea edits with their selection and lets undo and IME use the fallback', () => {
  vi.useFakeTimers()
  const markdown = new ComposerMarkdown()
  const sync = vi.spyOn(markdown, 'sync')
  const box = document.createElement('textarea')
  Object.assign(box, { createValueRange: vi.fn() })
  const boxRef = { current: box }
  box.value = '# before'
  const decoration = () => createElement(ComposerDecorations, { boxRef, markdown, text: box.value })
  const view = render(decoration())
  try {
    act(() => vi.advanceTimersByTime(50))
    expect(sync).toHaveBeenLastCalledWith('# before', undefined)

    const input = (text: string, inputType: string, isComposing = false) => {
      box.setSelectionRange(2, 8)
      box.dispatchEvent(new InputEvent('beforeinput', { inputType, isComposing }))
      box.value = text
      box.dispatchEvent(new InputEvent('input', { inputType, isComposing }))
      view.rerender(decoration())
      act(() => vi.advanceTimersByTime(50))
    }
    input('# after', 'insertText')
    expect(sync).toHaveBeenLastCalledWith('# after', { before: '# before', after: '# after', start: 2, end: 8 })
    input('# before', 'historyUndo')
    expect(sync).toHaveBeenLastCalledWith('# before', undefined)
    input('# 新しい', 'insertText', true)
    expect(sync).toHaveBeenLastCalledWith('# 新しい', undefined)
    expect(markdown.runs()).toEqual([{ kind: 'heading', text: '# 新しい' }])
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

it('reuses the suffix once fence and list context converge across edits and mixed line breaks', () => {
  const markdown = new ComposerMarkdown()
  const suffix = '> reused\r\n# reused\n---'
  const edits = [
    '- Parent\r\n  - Child\r\n\r  ```sh\n  - code\r\n  ```\r\n# End\r\n',
    '- Parent\r\n  - Child\r\n\r  normal\n  - code\r\n  ```\r\n# End\r\n',
    '- Parent\r\n  - Child\r\n\r\n  normal\n  - code\r\n  ```\r\n# End\r\n',
    '- Parent\r\n  - Child\r\n\r\n  ```sh\n  - code\r\n  ```\r\n# End\r\n',
    '- Parent\r\n  - Child\r\n\r\n  ```sh\n  - code\r\n  ```\r\n# End\r\nMore\r\n',
  ]
  markdown.sync(edits[0] + suffix)
  const last = markdown.lines.at(-1)!.decoration
  for (const source of edits) {
    markdown.sync(source + suffix)
    expect(markdown.runs()).toEqual(composerMarkdown(source + suffix))
    expect(markdown.lines.at(-1)!.decoration).toBe(last)
  }
})

it('looks up a nested item for Shift+Enter using the latest cached context', () => {
  const markdown = new ComposerMarkdown()
  const prefix = '# Heading one ...\n> Example two ..\n'.repeat(1000)
  const nested = prefix + '- Parent\n  9. Item'
  markdown.sync(nested)
  const outside = markdown.lines[1998]!.decoration
  const sync = vi.spyOn(markdown, 'sync')
  expect(listLineBreak(nested + '!', nested.length + 1, markdown)).toEqual({ start: nested.length + 1, text: '\n  10. ' })
  expect(sync.mock.results[0]!.value).toBe(1)
  expect(markdown.lines[1998]!.decoration).toBe(outside)
  const fenced = prefix + '- Parent\n  ```\n  9. Item'
  expect(listLineBreak(fenced, fenced.length, markdown)).toBeNull()
})

describe('listLineBreak', () => {
  // The bar marks the caret before and after the edit, including when it splits an item.
  it.each([
    ['1. First|', '1. First\n2. |'],
    ['9. Ninth|\nFollowing text', '9. Ninth\n10. |\nFollowing text'],
    ['009) Ninth|', '009) Ninth\n010) |'],
    ['- First|Second', '- First\n- |Second'],
    ['+ Bullet|', '+ Bullet\n+ |'],
    ['* Bullet|', '* Bullet\n* |'],
    ['- Parent\n  - Child\n    1. Nested|', '- Parent\n  - Child\n    1. Nested\n    2. |'],
    ['- Parent\n\t- Child|', '- Parent\n\t- Child\n\t- |'],
    ['1. First\n2.   |', '1. First\n|'],
    ['1.|', '|'],
    ['- |\nFollowing text', '|\nFollowing text'],
    ['```\n- literal\n```\n- real|', '```\n- literal\n```\n- real\n- |'],
  ])('continues or ends the current list item in %j', (before, after) => {
    const caret = before.indexOf('|')
    const source = before.replace('|', '')
    const edit = listLineBreak(source, caret)!
    expect(source.slice(0, edit.start) + edit.text + '|' + source.slice(caret)).toBe(after)
  })

  it.each([
    '1.|2 is a decimal',
    '1. |Before the body',
    '- - -|',
    '> - Quoted|',
    '\\- Escaped|',
    '    - Indented code|',
    '```md\n- Fenced code|',
    '- ```md|',
    '- ```md\n  - Code inside a list|',
    '999999999. Last valid ordinal|',
  ])('leaves the newline to the textarea in %j', (before) => {
    expect(listLineBreak(before.replace('|', ''), before.indexOf('|'))).toBeNull()
  })
})
