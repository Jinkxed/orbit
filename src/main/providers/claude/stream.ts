/**
 * The slice of Claude Code's stream-json protocol Orbit reads and writes
 * (`claude -p --input-format stream-json --output-format stream-json`).
 * Shapes recorded from Claude Code 2.1.319; see tests/fixtures/claude.
 */
import type { Readable, Writable } from 'node:stream'
import { readLines } from '../../lines'
import { isFile, isPdf, PDF_MEDIA_TYPE, type Attachment, type AttachmentKind } from '../../../shared/attachments'

export interface TextBlock {
  type: 'text'
  text: string
}
export interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}
/** Thinking as the CLI returns it: summarized with --thinking-display summarized, empty when the display is omitted. */
export interface ThinkingBlock {
  type: 'thinking'
  thinking: string
}
export type ContentBlock = TextBlock | ToolUseBlock | ThinkingBlock | { type: 'tool_result' | string }

export interface CanUseToolRequest {
  subtype: 'can_use_tool'
  tool_name: string
  input: Record<string, unknown>
  description?: string
  tool_use_id?: string
  [key: string]: unknown
}

export type StreamMessage =
  | { type: 'system'; subtype: string; session_id?: string; [key: string]: unknown }
  /**
   * parent_tool_use_id: null on the session's own messages; on a subagent's (an Agent call, a forked skill), the id of the
   * call that started it (`forked-command-…` for a forked skill run as the prompt). The adapter's `assistant` case keeps a subagent's
   * apart from the session's own.
   */
  | { type: 'assistant'; message: { content: ContentBlock[] }; error?: string; parent_tool_use_id?: string | null }
  | { type: 'user'; message: unknown }
  | { type: 'control_request'; request_id: string; request: { subtype: string; [key: string]: unknown } }
  | {
      type: 'control_response'
      response: { subtype: 'success' | 'error'; request_id: string; response?: unknown; error?: string }
    }
  | { type: 'control_cancel_request'; request_id: string }
  | { type: 'result'; subtype: string; is_error: boolean; permission_denials?: unknown; result?: string; errors?: string[] }
  | { type: 'rate_limit_event' | 'stream_event' | string; [key: string]: unknown }

/** A permission rule: `Tool` alone, or `Tool(ruleContent)`. */
export interface PermissionRule {
  toolName: string
  ruleContent?: string
}

/** A scoped allow rule, verified against Claude Code (approval-session fixtures). */
export type AllowRule = {
  type: 'addRules'
  rules: PermissionRule[]
  behavior: 'allow'
  destination: 'session' | 'localSettings' | 'projectSettings'
}

export type PermissionResult =
  | { behavior: 'allow'; updatedInput: Record<string, unknown>; updatedPermissions?: AllowRule[] }
  | { behavior: 'deny'; message: string }

/** An image as a content block of a user message: its bytes inline as base64. */
export interface ImageBlock {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string }
}

/**
 * A PDF as a content block of a user message: its bytes inline as base64, titled with its file name. The CLI keeps the
 * title in the session's transcript (Claude Code 2.1.319), which is how the thread names the PDF later.
 */
export interface DocumentBlock {
  type: 'document'
  title: string
  source: { type: 'base64'; media_type: typeof PDF_MEDIA_TYPE; data: string }
}

/** Whether Claude takes this attachment inline: an image of the inline types, or a PDF. Any other file goes by path. */
export const isInline = (a: AttachmentKind): boolean => isPdf(a) || !isFile(a)

function attachmentBlock(a: Attachment): ImageBlock | DocumentBlock {
  if (isPdf(a)) return { type: 'document', title: a.name, source: { type: 'base64', media_type: PDF_MEDIA_TYPE, data: a.data } }
  // A file of another type has no inline block: sent as one it would be refused as an image.
  if (isFile(a)) throw new Error(`${a.name} cannot go inline: only images and PDFs do`)
  return { type: 'image', source: { type: 'base64', media_type: a.mediaType, data: a.data } }
}

/**
 * A user message: its text alone, or with attachments, content blocks with the images and PDFs first and the text
 * after them (left out when empty). Only inline attachments (isInline) belong here; other files ride in the text.
 */
export const userMessage = (text: string, attachments: readonly Attachment[] = []) => ({
  type: 'user',
  message: {
    role: 'user',
    content: attachments.length === 0 ? text : [...attachments.map(attachmentBlock), ...(text ? [{ type: 'text', text } satisfies TextBlock] : [])],
  },
})

/** An MCP server's name as Claude Code puts it in tool names (`claude.ai Slack` -> `claude_ai_Slack`). */
export const claudeServerName = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, '_')

export const controlRequest = (requestId: string, request: { subtype: string }) => ({
  type: 'control_request',
  request_id: requestId,
  request,
})

export const controlResponse = (requestId: string, response: unknown) => ({
  type: 'control_response',
  response: { subtype: 'success', request_id: requestId, response },
})

export const controlError = (requestId: string, error: string) => ({
  type: 'control_response',
  response: { subtype: 'error', request_id: requestId, error },
})

/** Calls cb for each JSON line on the stream; non-JSON output is ignored. */
export function readMessages(input: Readable, cb: (m: StreamMessage) => void): void {
  readLines(input, (line) => {
    let msg: StreamMessage
    try {
      msg = JSON.parse(line) as StreamMessage
    } catch {
      return
    }
    cb(msg)
  })
}

/** Writes one message per line. Returns false when the stream is already closed. */
export function writeMessage(output: Writable, msg: unknown): boolean {
  if (output.destroyed || output.writableEnded) return false
  output.write(`${JSON.stringify(msg)}\n`)
  return true
}
