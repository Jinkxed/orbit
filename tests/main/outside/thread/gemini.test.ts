import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseGeminiThread } from '../../../../src/main/outside/thread/gemini'
import type { RecordLine } from '../../../../src/main/outside/thread/tail'

/** A real agy record (transcript_full.jsonl) as record lines, each at its byte offset. */
function recordLines(name: string): RecordLine[] {
  const text = readFileSync(join(__dirname, '../../../fixtures/gemini', name), 'utf8')
  const out: RecordLine[] = []
  let offset = 0
  for (const line of text.split('\n')) {
    if (line) out.push({ text: line, offset })
    offset += Buffer.byteLength(line) + 1
  }
  return out
}

describe('parseGeminiThread', () => {
  it("reads a real record as the person's prompts, the tool calls between them and the answer", () => {
    expect(parseGeminiThread(recordLines('full-write-and-run.jsonl'))).toEqual({
      items: [
        {
          kind: 'user',
          id: 'step-0',
          text: 'Create a file hello.txt containing the word orbit, then run `cat hello.txt` and tell me what it printed.',
          at: '2026-12-02T15:59:01Z',
        },
        // Two tool steps with only their outputs between them: one run of tool calls.
        {
          kind: 'tools',
          id: 'step-1:0',
          calls: [
            { name: 'write_file', summary: '/tmp/orbit-acp-probe/ws/hello.txt' },
            { name: 'run_command', summary: 'cat hello.txt' },
          ],
        },
        {
          kind: 'assistant',
          id: 'step-5',
          text: 'Created [hello.txt](file:///tmp/orbit-acp-probe/ws/hello.txt) and ran `cat hello.txt`, which printed:\n\n```\norbit\n```',
          at: '2026-12-02T15:59:19Z',
        },
        // The system notice and the API error that followed are not part of the thread.
        {
          kind: 'user',
          id: 'step-6',
          text: 'What word is in hello.txt? Answer from memory, no tools. Then count slowly from 1 to 200, one number per line.',
          at: '2026-12-02T15:59:51Z',
        },
      ],
      taskCalls: [],
    })
  })

  it('names each file tool by its path and a command by its command line, and shows an image prompt by its text', () => {
    const { items } = parseGeminiThread(recordLines('full-tools-image-cancel.jsonl'))
    const tools = items.filter((i) => i.kind === 'tools')
    expect(tools.flatMap((t) => (t.kind === 'tools' ? t.calls : []))).toEqual([
      { name: 'write_file', summary: '/tmp/orbit-acp-t3/ws/notes.txt' },
      { name: 'edit_file', summary: '/tmp/orbit-acp-t3/ws/notes.txt' },
      { name: 'read_file', summary: '/tmp/orbit-acp-t3/ws/big.txt' },
      { name: 'run_command', summary: 'ls missing-dir' },
    ])
    expect(items.filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''))).toEqual([
      'Write notes.txt with lines a, b, c; then edit it to change b to B; then view the first 5 lines of big.txt with your file viewer; then run `ls missing-dir`; then say done.',
      'What color is this image? One word.',
      'Count from 1 to 300, one number per line, no tools.',
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'tools', 'assistant', 'user', 'assistant', 'user'])
    // None of agy's wrapper or metadata reaches the thread.
    expect(JSON.stringify(items)).not.toMatch(/USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|uploaded_media/)
  })

  it('shows the images a prompt attached, through the loader, and a prompt that is only images', () => {
    const asked: unknown[] = []
    const { items } = parseGeminiThread(recordLines('full-tools-image-cancel.jsonl'), (media) => {
      asked.push(media)
      return 'data:image/png;base64,AAAA'
    })
    expect(asked).toEqual([{ mediaType: 'image/png', uri: expect.stringMatching(/\/\.user_uploaded\/uploaded_media_\d+\.png$/) }])
    const image = items.find((i) => i.kind === 'user' && i.text === 'What color is this image? One word.')
    expect(image).toMatchObject({ images: ['data:image/png;base64,AAAA'] })
    // Without a loader, or when it cannot load the file, the prompt shows its text alone.
    const plain = parseGeminiThread(recordLines('full-tools-image-cancel.jsonl'), () => null).items
    expect(plain.find((i) => i.kind === 'user' && i.text.startsWith('What color'))).not.toHaveProperty('images')
    // A prompt that is only an image still shows, as its image.
    const lines = recordLines('full-tools-image-cancel.jsonl').map((l) =>
      l.text.includes('uploaded_media_') ? { ...l, text: l.text.replace('What color is this image? One word.', '') } : l,
    )
    const only = parseGeminiThread(lines, () => 'data:image/png;base64,AAAA').items.filter((i) => i.kind === 'user')
    expect(only[1]).toMatchObject({ text: '', images: ['data:image/png;base64,AAAA'] })
  })

  it("shows a tool step's thinking as its text, then its parallel calls in order, and leaves an answer's thinking out", () => {
    const { items } = parseGeminiThread(recordLines('full-parallel-calls.jsonl'))
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tools', 'assistant'])
    // Step 1 wrote no text but called tools: its thinking narrates them, as Claude's and Codex's text would.
    expect(items[1]).toMatchObject({ kind: 'assistant', id: 'step-1', text: expect.stringMatching(/^User restricts execution methods/) })
    expect(items[2]).toEqual({
      kind: 'tools',
      id: 'step-1:0',
      calls: [
        { name: 'read_file', summary: '/tmp/orbit-acp-t3/ws' },
        { name: 'read_file', summary: '/tmp/orbit-acp-t3/ws/big.txt' },
      ],
    })
    // Step 4 answered in text: that is what shows, never its thinking.
    expect(items[3]).toMatchObject({ kind: 'assistant', text: expect.stringMatching(/^I cannot complete this request without shell commands/) })
    expect(JSON.stringify(items)).not.toContain('Target path is a directory')
  })

  it('shows nothing for a step that wrote no text and called no tools, whatever its thinking', () => {
    const step = { step_index: 3, type: 'PLANNER_RESPONSE', content: '', thinking: '**Planning**\n\nStill deciding.' }
    expect(parseGeminiThread([{ text: JSON.stringify(step), offset: 0 }]).items).toEqual([])
  })

  it("shows a prompt Orbit sent with its context block as the person's words alone", () => {
    const [prompt] = recordLines('full-write-and-run.jsonl')
    const step = JSON.parse(prompt!.text)
    step.content = step.content.replace('<USER_REQUEST>\n', '<USER_REQUEST>\nFix the bug.\n\n<orbit_context>\nContext from Orbit\nnotes\n</orbit_context>\n')
    expect(parseGeminiThread([{ text: JSON.stringify(step), offset: 0 }]).items[0]).toMatchObject({
      kind: 'user',
      text: expect.stringMatching(/^Fix the bug\.\s+Create a file hello\.txt/),
    })
    expect(JSON.stringify(parseGeminiThread([{ text: JSON.stringify(step), offset: 0 }]).items)).not.toContain('orbit_context')
  })

  it('skips a torn line and keys a line with no step index by its offset', () => {
    const [prompt] = recordLines('full-write-and-run.jsonl')
    const unindexed = { text: prompt!.text.replace('"step_index":0,', ''), offset: 42 }
    expect(parseGeminiThread([{ text: prompt!.text.slice(0, 50), offset: 0 }, unindexed]).items).toEqual([
      expect.objectContaining({ kind: 'user', id: '@42' }),
    ])
  })

  it("shows the shell commands a prompt opens with (Orbit's `!`) as shell items, then the person's words", () => {
    // A real agy record of a prompt Orbit sent after `! echo hi`: agy wraps the whole text in <USER_REQUEST>.
    expect(parseGeminiThread(recordLines('transcript-bang-shell.jsonl')).items).toEqual([
      { kind: 'shell', id: 'step-0:sh0', at: '2026-12-02T17:42:43Z', command: 'echo hi', stdout: 'hi', stderr: '' },
      { kind: 'user', id: 'step-0', text: 'What did the command I ran print? Answer with just that word, no tools.', at: '2026-12-02T17:42:43Z' },
      { kind: 'assistant', id: 'step-1', text: 'hi', at: expect.any(String) },
    ])
  })

  it('shows a PDF Orbit sent ahead of the words as a file by name, not as text', () => {
    // A real agy record (2026-12-02) of a prompt Orbit sent with a PDF: agy keeps the PDF line as sent, then reads the file.
    const items = parseGeminiThread(recordLines('transcript-pdf.jsonl')).items
    expect(items[0]).toEqual({
      kind: 'user',
      id: 'step-0',
      text: 'What is the secret word in the attached PDF? Answer with only the word.',
      at: '2026-12-02T20:03:36Z',
      files: ['quarterly-report.pdf'],
    })
    expect(items).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'PLATYPUS' }))
  })

  it('shows a prompt that is only shell commands as shell items alone', () => {
    const content = '<USER_REQUEST>\n<bash-input>ls</bash-input><bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>'
    const line = JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-02T17:42:43Z', content })
    expect(parseGeminiThread([{ text: line, offset: 0 }]).items).toEqual([
      { kind: 'shell', id: 'step-0:sh0', at: '2026-12-02T17:42:43Z', command: 'ls', stdout: 'a.txt', stderr: '' },
    ])
  })

  it('loads images newest first and leaves out older ones past the budget, counted on their message', () => {
    const step = (n: number) =>
      JSON.stringify({
        step_index: n, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-02T17:42:43Z',
        content: `<USER_REQUEST>\nimage ${n}\n</USER_REQUEST>`, media: [{ mime_type: 'image/png', uri: `/u/${n}.png` }],
      })
    const lines = [0, 1, 2].map((n) => ({ text: step(n), offset: n * 1000 }))
    const loaded: string[] = []
    const url = (n: string) => `data:image/png;base64,${n.repeat(10)}`
    const parsed = parseGeminiThread(lines, (m) => (loaded.push(m.uri), url(m.uri.slice(3, 4))), url('0').length * 2)
    // The oldest is left out but still counted, so its message keeps its place.
    expect(parsed.items.map((i) => (i.kind === 'user' ? [i.text, i.images?.length ?? 0, i.imagesOmitted ?? 0] : null))).toEqual([
      ['image 0', 0, 1],
      ['image 1', 1, 0],
      ['image 2', 1, 0],
    ])
    // Once the budget is spent nothing more is read.
    expect(loaded).toEqual(['/u/2.png', '/u/1.png'])
  })
})
