import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

export type SessionBackend = 'claude' | 'codex'

export interface SessionSample {
  backend: SessionBackend
  /** Last path segment of the session's working folder. */
  folder: string
  /** ISO date of the transcript file's mtime. */
  date: string
  firstUser: string
  lastAssistant: string
}

export interface Extracted {
  cwd: string | null
  firstUser: string
  lastAssistant: string
}

const SKIPPED_SEGMENTS = ['tmp', 'scratchpad', 'cockpit-probe']
/** Sessions kept per working folder, so the sample spans several projects. */
export const MAX_PER_FOLDER = 2

/** Working folders that belong to Orbit itself, probes, or temp space, matched on path segments. */
export function isSkippedFolder(cwd: string): boolean {
  if (cwd === '/private/var' || cwd.startsWith('/private/var/')) return true
  return cwd.split('/').some((seg) => SKIPPED_SEGMENTS.includes(seg) || seg.startsWith('orbit-'))
}

/** Longest input text handed to a model; pasted blobs would otherwise dominate the run. */
export const INPUT_MAX_CHARS = 6000

function parseLines(text: string): Record<string, any>[] {
  const out: Record<string, any>[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // a partially written last line
    }
  }
  return out
}

/** Text blocks only: tool calls, tool results and thinking are never read. */
function textOf(content: unknown, blockTypes: string[]): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && blockTypes.includes(b.type) && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n')
    .trim()
}

/** Injected context (system reminders, command wrappers, AGENTS text), not something Chad typed. */
function isInjected(text: string): boolean {
  return text.startsWith('<') || text.startsWith('# AGENTS') || text.startsWith('Caveat:')
}

function finish(cwd: string | null, users: string[], assistants: string[]): Extracted | null {
  if (!users.length || !assistants.length) return null
  return { cwd, firstUser: users[0]!, lastAssistant: assistants[assistants.length - 1]! }
}

/** First user and last assistant text of a Claude Code transcript; null without at least one of each. */
export function extractClaude(jsonl: string): Extracted | null {
  let cwd: string | null = null
  const users: string[] = []
  const assistants: string[] = []
  for (const d of parseLines(jsonl)) {
    if (d.isSidechain) continue
    if (!cwd && typeof d.cwd === 'string') cwd = d.cwd
    if (d.type === 'user' && !d.isMeta) {
      const t = textOf(d.message?.content, ['text'])
      if (t && !isInjected(t)) users.push(t)
    } else if (d.type === 'assistant') {
      const t = textOf(d.message?.content, ['text'])
      if (t) assistants.push(t)
    }
  }
  return finish(cwd, users, assistants)
}

/** First user and last assistant text of a Codex rollout; null for subagent or guardian threads or without both. */
export function extractCodex(jsonl: string): Extracted | null {
  let cwd: string | null = null
  const users: string[] = []
  const assistants: string[] = []
  for (const d of parseLines(jsonl)) {
    const p = d.payload ?? {}
    if (d.type === 'session_meta') {
      if (p.thread_source && p.thread_source !== 'user') return null
      if (p.source && typeof p.source === 'object') return null
      if (typeof p.cwd === 'string') cwd = p.cwd
    } else if (d.type === 'response_item' && p.type === 'message') {
      if (p.role === 'user') {
        const t = textOf(p.content, ['input_text'])
        if (t && !isInjected(t)) users.push(t)
      } else if (p.role === 'assistant') {
        const t = textOf(p.content, ['output_text'])
        if (t) assistants.push(t)
      }
    }
  }
  return finish(cwd, users, assistants)
}

function* walk(root: string): Generator<{ file: string; mtimeMs: number }> {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = join(root, e.name)
    if (e.isDirectory()) yield* walk(p)
    else if (e.name.endsWith('.jsonl')) yield { file: p, mtimeMs: statSync(p).mtimeMs }
  }
}

function sampleBackend(
  backend: SessionBackend,
  root: string,
  extract: (text: string) => Extracted | null,
  count: number,
): SessionSample[] {
  const files = [...walk(root)].sort((a, b) => b.mtimeMs - a.mtimeMs)
  const out: SessionSample[] = []
  const perFolder = new Map<string, number>()
  for (const { file, mtimeMs } of files) {
    if (out.length >= count) break
    const ex = extract(readFileSync(file, 'utf8'))
    if (!ex?.cwd || isSkippedFolder(ex.cwd)) continue
    const used = perFolder.get(ex.cwd) ?? 0
    if (used >= MAX_PER_FOLDER) continue
    perFolder.set(ex.cwd, used + 1)
    out.push({
      backend,
      folder: basename(ex.cwd),
      date: new Date(mtimeMs).toISOString().slice(0, 10),
      firstUser: ex.firstUser.slice(0, INPUT_MAX_CHARS),
      lastAssistant: ex.lastAssistant.slice(0, INPUT_MAX_CHARS),
    })
  }
  return out
}

export interface SampleOptions {
  claudeRoot: string
  codexRoot: string
  perBackend?: number
}

/** The most recent usable sessions per backend (by file mtime), Claude first then Codex. */
export function sampleSessions(opts: SampleOptions): SessionSample[] {
  const n = opts.perBackend ?? 6
  return [
    ...sampleBackend('claude', opts.claudeRoot, extractClaude, n),
    ...sampleBackend('codex', opts.codexRoot, extractCodex, n),
  ]
}
