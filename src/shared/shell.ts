import { joinParagraphs } from './text'

/** Why a bare `!` runs nothing. */
export const EMPTY_COMMAND = 'Type a command after !'

/**
 * A `!` message's shell command: the rest of the message, trimmed (empty for a bare `!`); null for any other message.
 * As in Claude Code's shell mode, it runs in the session's folder and does not start a turn.
 */
export function shellCommand(text: string): string | null {
  const t = text.trimStart()
  return t.startsWith('!') ? t.slice(1).trim() : null
}

/** A shell command as Chad types it to run one: shellCommand's inverse. */
export const shellText = (command: string): string => `!${command}`

/** A shell command Chad ran from a session's composer, kept by Orbit until his next message carries it. */
export interface ShellRun {
  id: string
  command: string
  /** Output so far, each stream bounded (main's ShellRuns keeps its head and tail around a truncation marker). */
  stdout: string
  stderr: string
  /** Its exit code once it ended on its own; null while it runs, or when a signal ended it or it never started. */
  exitCode: number | null
  /** The signal that ended it, else null. */
  signal: string | null
  /** Chad stopped it. */
  stopped: boolean
  /** Why it could not start, else null. */
  error: string | null
  running: boolean
}

/** A shell command as a session's record shows it; `command` is null for output recorded without its input. */
export interface RecordedShell {
  command: string | null
  stdout: string
  stderr: string
}

/** How a finished command ended, when not with exit code 0; null while it runs and when it succeeded. */
function endNote(run: ShellRun): string | null {
  if (run.running) return null
  if (run.error) return `Could not run: ${run.error}`
  if (run.stopped) return 'Stopped'
  if (run.signal) return `Ended by ${run.signal}`
  return run.exitCode !== null && run.exitCode !== 0 ? `Exit code ${run.exitCode}` : null
}

/**
 * A command's output as the thread shows it and the agent reads it: stdout, and stderr with how it ended appended when
 * it failed (exit code, stop, or why it could not start). Trailing newlines are dropped.
 */
export function shellOutput(run: ShellRun): { stdout: string; stderr: string } {
  const stderr = run.stderr.replace(/\n+$/, '')
  const note = endNote(run)
  return { stdout: run.stdout.replace(/\n+$/, ''), stderr: note ? (stderr ? `${stderr}\n${note}` : note) : stderr }
}

/**
 * Only what could open or close a shell-mode tag (`<bash-`, `[bash-`, and their closing forms) is escaped, and only
 * that is read back, so the agent and the thread see commands and output exactly as they were (`2>&1`, markup,
 * entities). A record that escaped more (the Claude desktop app escapes every angle bracket) shows as it was recorded.
 */
const escape = (s: string): string => s.replace(/<(\/?bash-)/g, '&lt;$1').replace(/\[(\/?bash-)/g, '&#91;$1')
const unescape = (s: string): string => s.replace(/&lt;(\/?bash-)/g, '<$1').replace(/&#91;(\/?bash-)/g, '[$1')

/**
 * Commands and their output as Claude Code records shell mode (`<bash-input>`, then `<bash-stdout>` and
 * `<bash-stderr>`), one line per command, the text escaped so it cannot close a tag.
 */
export function shellContext(runs: readonly ShellRun[]): string {
  return runs
    .map((run) => {
      const { stdout, stderr } = shellOutput(run)
      return `<bash-input>${escape(run.command)}</bash-input><bash-stdout>${escape(stdout)}</bash-stdout><bash-stderr>${escape(stderr)}</bash-stderr>`
    })
    .join('\n')
}

/** A message with the commands Chad ran since his last one before it, as the agent reads them; unchanged when none. */
export const withShellContext = (runs: readonly ShellRun[], text: string): string => (runs.length ? joinParagraphs(shellContext(runs), text) : text)

/**
 * A shell-mode tag, each match right after the one before (sticky), also as `[bash-input]` once a live Claude
 * session's inbox has neutralized its angle brackets.
 */
const LEADING_TAG_RE = /\s*[<[]bash-(input|stdout|stderr)[>\]]([\s\S]*?)[<[]\/bash-\1[>\]]/gy

interface ShellTag {
  kind: 'input' | 'stdout' | 'stderr'
  value: string
}

/**
 * The shell-mode blocks a message opens with. Only those: shell mode writes them ahead of the words, and tags quoted
 * further on (a message about this feature, a file printed in one) are words.
 */
const leadingTags = (text: string): RegExpExecArray[] => [...text.matchAll(LEADING_TAG_RE)]

/** Where a message's leading blocks (leadingTags) end. */
const endOf = (tags: readonly RegExpExecArray[]): number => {
  const last = tags.at(-1)
  return last ? last.index + last[0].length : 0
}

/**
 * A message's words after its leading blocks: the whitespace that parts them goes (blank lines, or spaces on the
 * blocks' own line); the words keep their own layout (an indented code block). With no blocks, the text as it is.
 */
const wordsAfter = (text: string, end: number): string => (end ? text.slice(end).replace(/^\s*\n|^[^\S\n]+/, '').trimEnd() : text)

/**
 * A recorded message's leading shell-mode blocks (from Claude Code's shell mode, or Orbit's withShellContext), in
 * order, and the rest of its text. Which command an output block belongs to is the thread's to decide (addShellItems).
 */
export function splitShellBlocks(text: string): { tags: ShellTag[]; text: string } {
  const tags = leadingTags(text)
  return { tags: tags.map((m) => ({ kind: m[1] as ShellTag['kind'], value: unescape(m[2]!) })), text: wordsAfter(text, endOf(tags)) }
}

/**
 * Messages recorded as one (a line that merges several queued replies), as one message: every message's shell blocks
 * first, in order, then their words as paragraphs, so the joined text still opens with all its blocks
 * (splitShellBlocks). One message is returned as it is.
 */
export function joinShellMessages(messages: readonly string[]): string {
  if (messages.length < 2) return messages[0] ?? ''
  const blocks: string[] = []
  const words: string[] = []
  for (const m of messages) {
    const end = endOf(leadingTags(m))
    blocks.push(m.slice(0, end).trim())
    words.push(wordsAfter(m, end))
  }
  return joinParagraphs(blocks.filter(Boolean).join('\n'), ...words)
}
