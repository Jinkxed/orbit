import { withImages } from '../../../shared/attachments'
import { withoutOrbitContext } from '../../../shared/handoffText'
import { addShellItems, addToolCall, withFiles, type ParsedThread, type ThreadItem, type ThreadToolCall } from '../../../shared/thread'
import { firstTargetString, TOOL_TARGET_KEYS } from '../../../shared/toolTarget'
import { parseStep, responseText, stepMedia, toolCallsOf, userRequestParts, type GeminiMedia, type GeminiToolCall } from '../../providers/gemini/transcript'
import { isoAt, itemId, oneLine, type RecordLine } from './tail'

/**
 * How much image data a Gemini thread carries, newest images first. agy records an image as a file path, so the
 * record's read window does not bound them as it bounds the inline images of a Claude or Codex record.
 */
export const THREAD_IMAGE_CHARS = 16 * 1024 * 1024

/**
 * Argument keys that name what a Gemini tool call acts on: run_command's command line, the file tools' path (as agy's
 * ACP tools name them), the lower-case keys other tools may use, then run_command's own one-line description.
 */
const GEMINI_TARGET_KEYS = ['CommandLine', 'Path', ...TOOL_TARGET_KEYS, 'toolSummary']

/** A Gemini tool call as the thread shows it: its ACP tool name and its target on one line. */
const geminiToolCall = (call: GeminiToolCall): ThreadToolCall => ({ name: call.name, summary: oneLine(firstTargetString(call.args, GEMINI_TARGET_KEYS)) })

/**
 * An Antigravity CLI record's lines (transcript_full.jsonl) as thread items: each USER_INPUT as what the person sent
 * (without agy's wrapper and metadata blocks, or the context block Orbit sends with a fork's first message) after the
 * shell commands it opens with as shell items, each PLANNER_RESPONSE's text as an assistant item and its tool calls as
 * tool calls. Tool outputs (GENERIC steps), thinking, system messages and API errors are not part of the thread, but the
 * text of tool outputs since Chad's last message is kept (toolOutputs), to find folders macOS kept them from. An
 * image the person attached is recorded as the path agy saved it at; `loadImage` turns one into a data URL the thread
 * shows (null: it does not show), so the parse itself stays pure. Images load newest first until `imageChars` of them
 * are held; one that does not show is counted on its message (imagesOmitted). Gemini has no task-list tool Orbit reads.
 */
export function parseGeminiThread(
  lines: RecordLine[],
  loadImage?: (media: GeminiMedia, maxChars: number) => string | null,
  imageChars = THREAD_IMAGE_CHARS,
): ParsedThread {
  const steps = lines.map(parseStep)
  const images = new Map<number, { urls: string[]; omitted: number }>()
  let left = imageChars
  for (let i = steps.length - 1; loadImage && i >= 0 && left > 0; i--) {
    const step = steps[i]
    if (step?.type !== 'USER_INPUT') continue
    const media = stepMedia(step)
    const urls = media.flatMap((m) => {
      const url = loadImage(m, left)
      if (!url || url.length > left) return []
      left -= url.length
      return [url]
    })
    images.set(i, { urls, omitted: media.length - urls.length })
  }
  const items: ThreadItem[] = []
  /** The text of each tool output since the last message Chad sent (ParsedThread.toolOutputs). */
  let toolOutputs: string[] = []
  for (const [i, line] of lines.entries()) {
    const step = steps[i]
    if (!step) continue
    const id = itemId(typeof step.step_index === 'number' ? `step-${step.step_index}` : null, line)
    const at = isoAt(step.created_at)
    if (step.type === 'USER_INPUT') {
      // PDFs Orbit attached ride ahead of the text as pdfLine lines; they show as files, not as text. Shell commands
      // Chad ran from Orbit (`!cmd`) ride ahead of his words; they show as commands with output.
      const { text: said, files } = userRequestParts(step.content)
      const text = addShellItems(items, id, withoutOrbitContext(said), at)
      // An image left out still says it was there, so an image-only message keeps its place in the thread. Images
      // never looked at (no loader, or past the budget's end) count as left out too.
      const { urls, omitted } = images.get(i) ?? { urls: [], omitted: loadImage ? stepMedia(step).length : 0 }
      if (text || urls.length > 0 || omitted > 0 || files.length > 0) {
        items.push({ kind: 'user', id, text, at, ...withImages(urls), ...(omitted > 0 ? { imagesOmitted: omitted } : {}), ...withFiles(files) })
        toolOutputs = []
      }
    } else if (step.type === 'PLANNER_RESPONSE') {
      const text = responseText(step)
      if (text) items.push({ kind: 'assistant', id, text, at })
      toolCallsOf(step).forEach((call, i) => addToolCall(items, `${id}:${i}`, geminiToolCall(call)))
    } else if (step.type === 'GENERIC') {
      // A tool's output, and its error when it failed.
      for (const text of [step.content, step.error]) if (typeof text === 'string') toolOutputs.push(text)
    }
  }
  return { items, taskCalls: [], ...(toolOutputs.length > 0 ? { toolOutputs } : {}) }
}
