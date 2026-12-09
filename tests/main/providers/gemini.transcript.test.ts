// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  GEMINI_TAIL_BYTES,
  geminiRecordPath,
  readGeminiHistory,
  userRequestText,
} from '../../../src/main/providers/gemini/transcript'

// Real agy 1.5.22 records (transcript_full.jsonl), captured over ACP:
// - write-and-run: a write_file and a run_command then the answer; then a prompt that hit a 503 and was cancelled.
// - tools-image-cancel: write/edit/read/failed command, three 503 retries, then the answer; an image prompt; a
//   prompt cancelled 3 s in (agy writes nothing for a cancel).
// - awaiting-permission: the first step of a turn, waiting on Orbit to approve its write.
const fixture = (name: string): string => readFileSync(join(__dirname, '../../fixtures/gemini', name), 'utf8')
const lines = (name: string): string[] => fixture(name).split('\n').filter(Boolean)

const REF = '9b641ed2-90bc-4c8a-9c84-f84ab0cc8ca4'
let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbit-agy-'))
})
afterEach(() => {
  chmodSync(home, 0o700)
  rmSync(home, { recursive: true, force: true })
})

const write = (content: string, ref = REF): string => {
  const path = geminiRecordPath(ref, home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

describe('geminiRecordPath', () => {
  it('names the full transcript, whose fields agy never cuts', () => {
    expect(geminiRecordPath(REF, '/h')).toBe(`/h/brain/${REF}/.system_generated/logs/transcript_full.jsonl`)
  })
})

describe('userRequestText', () => {
  it("recovers the person's text from agy's wrapper, without the metadata blocks", () => {
    const [first] = lines('full-write-and-run.jsonl')
    const text = userRequestText(JSON.parse(first!).content)
    expect(text).toBe('Create a file hello.txt containing the word orbit, then run `cat hello.txt` and tell me what it printed.')
  })

  it("drops the note agy adds for an uploaded image along with the rest of the metadata", () => {
    const image = lines('full-tools-image-cancel.jsonl').map((l) => JSON.parse(l)).find((s) => s.media)
    expect(image.content).toContain('The user has uploaded 1 image(s)')
    expect(userRequestText(image.content)).toBe('What color is this image? One word.')
  })

  it('reads content with no wrapper as itself, minus any metadata block', () => {
    expect(userRequestText('hello\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>')).toBe('hello')
    expect(userRequestText(undefined)).toBeNull()
  })
})

describe('readGeminiHistory', () => {
  it('reads a completed turn with its answer, then a turn whose last step is an API error as failed', async () => {
    write(fixture('full-write-and-run.jsonl'), 'ea73606f-285f-4870-a512-a63f1c9d3aed')
    const history = await readGeminiHistory('ea73606f-285f-4870-a512-a63f1c9d3aed', home)
    expect(history).toEqual({
      turns: [
        {
          userText: 'Create a file hello.txt containing the word orbit, then run `cat hello.txt` and tell me what it printed.',
          status: 'completed',
          assistantFinal: 'Created [hello.txt](file:///tmp/orbit-acp-probe/ws/hello.txt) and ran `cat hello.txt`, which printed:\n\n```\norbit\n```',
          // Each turn starts at its prompt step.
          startedAt: '2026-12-02T15:59:01Z',
          endedAt: '2026-12-02T15:59:19Z',
        },
        {
          userText: 'What word is in hello.txt? Answer from memory, no tools. Then count slowly from 1 to 200, one number per line.',
          status: 'failed',
          assistantFinal: null,
          startedAt: '2026-12-02T15:59:51Z',
          endedAt: '2026-12-02T15:59:51Z',
        },
      ],
      lastActivityAt: '2026-12-02T15:59:51Z',
      precision: 's',
      startedAt: '2026-12-02T15:59:01Z',
      // Recorded as gemini-4-hydrogen-high: the catalog id, without the thinking level.
      model: 'gemini-4-hydrogen',
    })
  })

  it("reads a prompt without the PDF lines Orbit sent ahead of it, as Orbit stored the message, so recovery matches it", async () => {
    write(fixture('transcript-pdf.jsonl'))
    const history = await readGeminiHistory(REF, home)
    expect(history?.turns.map((t) => t.userText)).toEqual(['What is the secret word in the attached PDF? Answer with only the word.'])
  })

  it("keeps a prompt's shell blocks in its text, as Orbit stored the message it sent, so recovery matches it", async () => {
    // A real record of a prompt Orbit sent after `! echo hi` (withShellContext put the blocks ahead of the words).
    write(fixture('transcript-bang-shell.jsonl'))
    const history = await readGeminiHistory(REF, home)
    expect(history?.turns).toEqual([
      {
        userText: '<bash-input>echo hi</bash-input><bash-stdout>hi</bash-stdout><bash-stderr></bash-stderr>\n\nWhat did the command I ran print? Answer with just that word, no tools.',
        status: 'completed',
        assistantFinal: 'hi',
        startedAt: expect.any(String),
        endedAt: expect.any(String),
      },
    ])
  })

  it('reads a turn that retried past 503s as completed, an image turn by its text, and a cancelled last turn as in progress', async () => {
    write(fixture('full-tools-image-cancel.jsonl'))
    const history = await readGeminiHistory(REF, home)
    expect(history?.turns.map((t) => [t.userText, t.status, t.endedAt])).toEqual([
      [
        'Write notes.txt with lines a, b, c; then edit it to change b to B; then view the first 5 lines of big.txt with your file viewer; then run `ls missing-dir`; then say done.',
        'completed',
        '2026-12-02T16:36:13Z',
      ],
      ['What color is this image? One word.', 'completed', '2026-12-02T16:36:16Z'],
      ['Count from 1 to 300, one number per line, no tools.', 'in_progress', null],
    ])
    expect(history?.turns[0]!.assistantFinal).toMatch(/^Done\.\n\n- Created and edited \[notes\.txt\]/)
    expect(history?.turns[1]!.assistantFinal).toBe('Red')
    expect(history?.lastActivityAt).toBe('2026-12-02T16:36:31Z')
  })

  it('reads a turn waiting on an approval as in progress', async () => {
    write(fixture('full-awaiting-permission.jsonl'))
    const history = await readGeminiHistory(REF, home)
    expect(history?.turns).toEqual([
      {
        userText: expect.stringMatching(/^Write notes\.txt with lines a, b, c;/),
        status: 'in_progress',
        assistantFinal: null,
        startedAt: '2026-12-02T16:34:37Z',
        endedAt: null,
      },
    ])
  })

  it("gives a running last turn's latest step as the thread shows it (its newest tool call), and none once the turn ended", async () => {
    // A real record waiting on an approval: its write_file call, by its path, as the thread view names it.
    write(fixture('full-awaiting-permission.jsonl'))
    expect((await readGeminiHistory(REF, home))?.step).toEqual({ tool: { name: 'write_file', summary: '/tmp/orbit-acp-t3/ws/notes.txt' }, text: null })
    // A later prompt ends that turn and starts one with no step yet.
    const [waiting, toolCall] = lines('full-awaiting-permission.jsonl')
    write([waiting, toolCall, lines('full-write-and-run.jsonl')[6]!].join('\n') + '\n')
    expect((await readGeminiHistory(REF, home))?.step).toBeUndefined()
    // Completed, then failed: no step.
    write(fixture('full-write-and-run.jsonl'))
    expect((await readGeminiHistory(REF, home))?.step).toBeUndefined()
  })

  it('gives no step for a turn an error ended after a tool call, and keeps the step through a response that says nothing', async () => {
    const [waiting, toolCall] = lines('full-awaiting-permission.jsonl')
    const error = lines('full-tools-image-cancel.jsonl').find((l) => JSON.parse(l).type === 'ERROR_MESSAGE')!
    write([waiting, toolCall, error].join('\n') + '\n')
    const failed = await readGeminiHistory(REF, home)
    expect(failed?.turns.at(-1)?.status).toBe('failed')
    expect(failed?.step).toBeUndefined()
    // A later response with neither a call nor text: the turn still runs, on the step before it.
    const empty = JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-02T16:34:40Z', model: 'gemini-4-hydrogen-high' })
    write([waiting, toolCall, empty].join('\n') + '\n')
    const running = await readGeminiHistory(REF, home)
    expect(running?.turns.at(-1)?.status).toBe('in_progress')
    expect(running?.step).toEqual({ tool: { name: 'write_file', summary: '/tmp/orbit-acp-t3/ws/notes.txt' }, text: null })
  })

  it("carries the newest thinking the thread does not show as text, as a headline, while no shown text came after it", async () => {
    const [waiting] = lines('full-awaiting-permission.jsonl')
    let index = 1
    const response = (fields: object) =>
      JSON.stringify({ step_index: index++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-02T16:34:40Z', model: 'gemini-4-hydrogen-high', ...fields })
    const thinkingOnly = response({ thinking: '**Checking the layout constraints**\n\nThe card grows past its column.' })
    const call = { name: 'run_command', args: { CommandLine: 'pnpm test' } }
    const stepOf = async (...steps: string[]) => {
      write([waiting, ...steps].join('\n') + '\n')
      return (await readGeminiHistory(REF, home))?.step
    }
    // Only thought so far: a step with only that thought.
    expect(await stepOf(thinkingOnly)).toEqual({ tool: null, text: null, thought: 'Checking the layout constraints' })
    // A tool call with no thinking of its own after it leaves it standing beside the call.
    expect(await stepOf(thinkingOnly, response({ tool_calls: [call] }))).toEqual({ tool: { name: 'run_command', summary: 'pnpm test' }, text: null, thought: 'Checking the layout constraints' })
    // A tool call whose thinking the thread shows as its text: those words are not said again as a thought.
    expect(await stepOf(thinkingOnly, response({ thinking: '**Running the tests**', tool_calls: [call] }))).toEqual({ tool: { name: 'run_command', summary: 'pnpm test' }, text: null })
    // Thinking in several sections stands for its newest section's heading.
    expect(await stepOf(response({ thinking: '**Checking the layout**\nIt clips.\n\n**Planning the fix**\nWiden it.' }))).toEqual({ tool: null, text: null, thought: 'Planning the fix' })
    // A later prompt starts a turn the thought before never stands in for.
    expect(await stepOf(thinkingOnly, lines('full-write-and-run.jsonl')[6]!)).toBeUndefined()
  })

  it('reads a turn a later prompt followed before it answered as interrupted, ended at its last step', async () => {
    const [waiting, toolCall] = lines('full-awaiting-permission.jsonl')
    const nextPrompt = lines('full-write-and-run.jsonl')[6]!
    write([waiting, toolCall, nextPrompt].join('\n') + '\n')
    const history = await readGeminiHistory(REF, home)
    expect(history?.turns.map((t) => [t.status, t.endedAt])).toEqual([
      ['interrupted', '2026-12-02T16:34:37Z'],
      ['in_progress', null],
    ])
  })

  it('skips a torn last line (a step being written)', async () => {
    const all = lines('full-write-and-run.jsonl')
    const nextPrompt = all[6]!
    write(all.slice(0, 6).join('\n') + '\n' + nextPrompt.slice(0, 80))
    const history = await readGeminiHistory(REF, home)
    expect(history?.turns.map((t) => t.status)).toEqual(['completed'])
    expect(history?.lastActivityAt).toBe('2026-12-02T15:59:19Z')
  })

  it('is null when there is no record, or the ref could not name one', async () => {
    expect(await readGeminiHistory(REF, home)).toBeNull()
    expect(await readGeminiHistory('../escape', home)).toBeNull()
  })

  it('throws when a record exists but cannot be read', async () => {
    // A folder where the record should be.
    mkdirSync(geminiRecordPath(REF, home), { recursive: true })
    await expect(readGeminiHistory(REF, home)).rejects.toThrow(/EISDIR/)
    if (process.getuid?.() === 0) return
    const other = '11111111-1111-4111-8111-111111111111'
    chmodSync(write(fixture('full-write-and-run.jsonl'), other), 0o000)
    await expect(readGeminiHistory(other, home)).rejects.toThrow(/EACCES/)
  })

  describe('a record larger than its read window', () => {
    // A real tool-output step, repeated to push earlier steps out of the window.
    const output = lines('full-tools-image-cancel.jsonl')[6]!
    const padding = (bytes: number): string => `${output}\n`.repeat(Math.ceil(bytes / (output.length + 1)))

    it('reads only the tail: the start is unknown, the last turn is whole', async () => {
      const [prompt, , , , , answer] = lines('full-write-and-run.jsonl')
      write(`${prompt}\n${answer}\n${padding(GEMINI_TAIL_BYTES)}${prompt}\n${answer}\n`)
      const history = await readGeminiHistory(REF, home)
      expect(history?.startedAt).toBeNull()
      expect(history?.turns.at(-1)).toMatchObject({ userText: expect.stringMatching(/^Create a file hello\.txt/), status: 'completed' })
      // The first turn's prompt lies before the window: only its tail steps are read, as a turn with no prompt.
      expect(history?.turns[0]!.userText).toBeNull()
    })

    it("reads further back for the last turn's prompt when the window starts inside that turn", async () => {
      const [prompt, , , , , answer] = lines('full-write-and-run.jsonl')
      write(`${prompt}\n${padding(GEMINI_TAIL_BYTES + 1024)}${answer}\n`)
      const history = await readGeminiHistory(REF, home)
      expect(history?.turns).toHaveLength(1)
      expect(history?.turns[0]).toMatchObject({ userText: expect.stringMatching(/^Create a file hello\.txt/), status: 'completed' })
      expect(history?.startedAt).toBe('2026-12-02T15:59:01Z')
    })

    it('reads further back when the last step alone is larger than the window', async () => {
      const [prompt] = lines('full-write-and-run.jsonl')
      const answer = JSON.parse(lines('full-write-and-run.jsonl')[5]!) as Record<string, unknown>
      const huge = JSON.stringify({ ...answer, content: 'x'.repeat(GEMINI_TAIL_BYTES + 1024) })
      write(`${prompt}\n${huge}\n`)
      const history = await readGeminiHistory(REF, home)
      expect(history?.turns).toHaveLength(1)
      expect(history?.turns[0]).toMatchObject({ userText: expect.stringMatching(/^Create a file hello\.txt/), status: 'completed' })
    })
  })
})
