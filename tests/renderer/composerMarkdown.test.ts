import { describe, expect, it } from 'vitest'
import { composerMarkdown, listLineBreak } from '../../src/renderer/composer/composerMarkdown'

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
