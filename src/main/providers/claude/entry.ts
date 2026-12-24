export interface Entry {
  uuid?: unknown
  type?: unknown
  cwd?: unknown
  entrypoint?: unknown
  timestamp?: unknown
  isMeta?: unknown
  isSidechain?: unknown
  isCompactSummary?: unknown
  isApiErrorMessage?: unknown
  promptSource?: unknown
  lastPrompt?: unknown
  /** Who sent a message the CLI did not get from its own user (`{ kind: 'peer', from, body? }` for an inbox message). */
  origin?: unknown
  /** What an `attachment` line carries (`{ type, ... }`), such as a message the person sent while a turn ran. */
  attachment?: unknown
  /** A `queue-operation` line's operation (`enqueue`, `dequeue`, `remove`) and, for enqueue and remove, the message. */
  operation?: unknown
  content?: unknown
  message?: { id?: unknown; content?: unknown; stop_reason?: unknown; model?: unknown }
}

export type Block = {
  type?: unknown
  text?: unknown
  name?: unknown
  id?: unknown
  tool_use_id?: unknown
  is_error?: unknown
  content?: unknown
  input?: unknown
  title?: unknown
  source?: unknown
  /** A `thinking` block's thinking: empty unless the CLI was asked for summarized thinking. */
  thinking?: unknown
}

export const blocks = (content: unknown): Block[] => (Array.isArray(content) ? (content as Block[]) : [])

export const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : blocks(content)
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join('\n')
