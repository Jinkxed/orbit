import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseClaudeThread } from '../../../../src/main/outside/thread/claude'
import { parseCodexThread } from '../../../../src/main/outside/thread/codex'
import { parseGeminiThread } from '../../../../src/main/outside/thread/gemini'
import { readThreadRecord, type RecordLine } from '../../../../src/main/outside/thread/tail'
import { forgetOrbitPosters, trustOrbitPosters } from '../../../../src/main/providers/claude/history'
import { orbitPoster, peerLine } from '../peerLines'
import { blockedFolders } from '../../../../src/shared/folderAccess'
import type { ParsedThread } from '../../../../src/shared/thread'

/** Folders macOS kept an agent's tools from, as each provider records the tool's output. */
const HOME = homedir()
const DOCS = `${HOME}/Documents`
const lines = (...records: object[]): RecordLine[] => records.map((r, i) => ({ text: JSON.stringify(r), offset: i * 1000 }))
/** The folders a parse's tool outputs were kept from, as readThreadRecord finds them. */
const blocked = (parsed: ParsedThread): string[] => blockedFolders(parsed.toolOutputs ?? [], HOME)

// Claude: a prompt, the tool call, its result as a user line of tool_result blocks.
const claudePrompt = (uuid: string, text: string) => ({ type: 'user', uuid, timestamp: '2026-12-02T10:00:00.000Z', message: { role: 'user', content: text } })
const claudeResult = (uuid: string, content: unknown, isError = true) => ({
  type: 'user',
  uuid,
  timestamp: '2026-12-02T10:00:02.000Z',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${uuid}`, content, is_error: isError }] },
})
const claudeAnswer = (uuid: string, text: string) => ({
  type: 'assistant',
  uuid,
  timestamp: '2026-12-02T10:00:03.000Z',
  message: { id: `msg_${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
})

// Codex: response items; a tool's output is a function or custom tool call output.
const codexItem = (payload: object) => ({ timestamp: '2026-12-02T10:00:00.000Z', type: 'response_item', payload })
const codexUser = (id: string, text: string) => codexItem({ type: 'message', id, role: 'user', content: [{ type: 'input_text', text }] })
const codexAssistant = (id: string, text: string) => codexItem({ type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text }] })

// Gemini (agy): steps; a tool's output is a GENERIC step.
const geminiStep = (step_index: number, type: string, extra: object) => ({ step_index, source: 'MODEL', type, status: 'DONE', created_at: '2026-12-02T10:00:00Z', ...extra })
const geminiUser = (n: number, text: string) => geminiStep(n, 'USER_INPUT', { source: 'USER_EXPLICIT', content: `<USER_REQUEST>${text}</USER_REQUEST>` })

describe('blocked folders in a thread', () => {
  it('Claude: a tool result saying macOS refused a guarded folder, as text or as text blocks', () => {
    expect(
      blocked(
        parseClaudeThread(
          lines(
            claudePrompt('u1', 'What is in my Documents?'),
            claudeResult('r1', `ls: ${DOCS}/contracts: Operation not permitted`),
            claudeResult('r2', [{ type: 'text', text: `EPERM: operation not permitted, open '${HOME}/Desktop/notes.txt'` }]),
          ),
        ),
      ),
    ).toEqual(['~/Documents', '~/Desktop'])
  })

  it('Codex: a function output, a code tool’s output holding the command’s JSON, and an output object holding its text', () => {
    expect(
      blocked(
        parseCodexThread(
          lines(
            codexUser('m1', 'List my downloads'),
            codexItem({ type: 'function_call_output', call_id: 'c1', output: `ls: ${HOME}/Downloads: Operation not permitted` }),
            codexItem({
              type: 'custom_tool_call_output',
              call_id: 'c2',
              output: [
                { type: 'input_text', text: 'Script completed\nOutput:\n' },
                { type: 'input_text', text: JSON.stringify({ exit_code: 1, output: `ls: ${HOME}/Documents: Operation not permitted\n` }) },
              ],
            }),
            codexItem({ type: 'function_call_output', call_id: 'c3', output: { content: `ls: ${HOME}/Desktop: Operation not permitted`, success: false } }),
          ),
        ),
      ),
    ).toEqual(['~/Downloads', '~/Documents', '~/Desktop'])
  })

  it('Gemini: a tool’s output step, and its error', () => {
    expect(
      blocked(
        parseGeminiThread(
          lines(
            geminiUser(0, 'Read my desktop plan'),
            geminiStep(1, 'GENERIC', { content: `cat: ${HOME}/Desktop/plan.md: Operation not permitted` }),
            geminiStep(2, 'GENERIC', { status: 'ERROR', content: '', error: `open ${DOCS}/a.txt: operation not permitted` }),
          ),
        ),
      ),
    ).toEqual(['~/Desktop', '~/Documents'])
  })

  it('only the latest turn’s blocks count: a message Chad sent since clears the earlier ones', () => {
    const claude = parseClaudeThread(
      lines(claudePrompt('u1', 'Read it'), claudeResult('r1', `ls: ${DOCS}: Operation not permitted`), claudePrompt('u2', 'Allowed it, try again'), claudeResult('r2', 'contracts\nnotes', false)),
    )
    expect(claude.toolOutputs).toEqual(['contracts\nnotes'])
    expect(blocked(claude)).toEqual([])
    const codex = parseCodexThread(
      lines(codexUser('m1', 'Read it'), codexItem({ type: 'function_call_output', call_id: 'c1', output: `ls: ${DOCS}: Operation not permitted` }), codexUser('m2', 'Again')),
    )
    expect(codex.toolOutputs).toBeUndefined()
    expect(blocked(codex)).toEqual([])
    const gemini = parseGeminiThread(lines(geminiUser(0, 'Read it'), geminiStep(1, 'GENERIC', { content: `ls: ${DOCS}: Operation not permitted` }), geminiUser(2, 'Again')))
    expect(gemini.toolOutputs).toBeUndefined()
    expect(blocked(gemini)).toEqual([])
  })

  it('Claude: a reply Orbit sent into the live session clears the earlier blocks, as Chad’s own message does', () => {
    trustOrbitPosters([orbitPoster(4242, ['Allowed it, try again'])])
    try {
      const at = '2026-12-02T10:00:04.000Z'
      const record = [
        ...lines(claudePrompt('u1', 'Read it'), claudeResult('r1', `ls: ${DOCS}: Operation not permitted`)),
        { text: peerLine('Allowed it, try again', { pid: 4242, uuid: 'p1', timestamp: at }), offset: 5000 },
      ]
      const parsed = parseClaudeThread(record)
      expect(parsed.items.at(-1)).toMatchObject({ kind: 'user', text: 'Allowed it, try again' })
      expect(parsed.toolOutputs).toBeUndefined()
      expect(blocked(parsed)).toEqual([])
    } finally {
      forgetOrbitPosters()
    }
  })

  it('Codex: a local shell call’s output', () => {
    expect(
      blocked(parseCodexThread(lines(codexUser('m1', 'List it'), codexItem({ type: 'local_shell_call_output', call_id: 'c1', output: `ls: ${HOME}/Desktop/x: Operation not permitted` })))),
    ).toEqual(['~/Desktop'])
  })

  it('is none for EPERM outside the guarded folders, or the phrase in a message rather than a tool’s output', () => {
    const said = `macOS says ${DOCS}: Operation not permitted, so allow it first.`
    expect(blocked(parseClaudeThread(lines(claudePrompt('u1', said), claudeResult('r1', 'rm: /System/Library/x: Operation not permitted'), claudeAnswer('a1', said))))).toEqual([])
    expect(
      blocked(parseCodexThread(lines(codexUser('m1', said), codexItem({ type: 'function_call_output', call_id: 'c1', output: `chmod: ${HOME}/code/run.sh: Operation not permitted` }), codexAssistant('m2', said)))),
    ).toEqual([])
    expect(
      blocked(parseGeminiThread(lines(geminiUser(0, said), geminiStep(1, 'PLANNER_RESPONSE', { content: said }), geminiStep(2, 'GENERIC', { content: 'ls: /private/var/db: Operation not permitted' })))),
    ).toEqual([])
  })
})

describe('readThreadRecord', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-blocked-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('carries the record’s blocked folders beside its thread, and none when there are none', async () => {
    const path = join(root, 'thread.jsonl')
    writeFileSync(path, [claudePrompt('u1', 'Read it'), claudeResult('r1', `ls: ${DOCS}: Operation not permitted`)].map((r) => JSON.stringify(r)).join('\n') + '\n')
    expect((await readThreadRecord(path, parseClaudeThread))?.blockedFolders).toEqual(['~/Documents'])
    const clean = join(root, 'clean.jsonl')
    writeFileSync(clean, JSON.stringify(claudePrompt('u1', 'Hello')) + '\n')
    expect(await readThreadRecord(clean, parseClaudeThread)).not.toHaveProperty('blockedFolders')
  })
})
