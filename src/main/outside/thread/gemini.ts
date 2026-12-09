import { withImages } from '../../../shared/attachments'
import { withoutOrbitContext } from '../../../shared/orbitContext'
import { addShellItems, addToolCall, withFiles, type ParsedThread, type ThreadItem } from '../../../shared/thread'
import { geminiToolCall, parseStep, responseText, stepMedia, thinkingText, toolCallsOf, userRequestParts, type GeminiMedia } from '../../providers/gemini/transcript'
import { isoAt, itemId, THREAD_IMAGE_CHARS, type RecordLine } from './tail'

/**
 * An Antigravity CLI record's lines (transcript_full.jsonl) as thread items: each USER_INPUT as what the person sent
 * (without agy's wrapper and metadata blocks, or the context block Orbit sends with a fork's first message) after the
 * shell commands it opens with as shell items, each PLANNER_RESPONSE's text as an assistant item (its thinking instead,
 * when it calls tools and wrote no text) and its tool calls as tool calls. Tool outputs (GENERIC steps), other thinking,
 * system messages and API errors are not part of the thread, but the text of tool outputs since Chad's last message is
 * kept (toolOutputs), to find folders macOS kept them from. An image the person attached is recorded as the path agy
 * saved it at; `loadImage` turns one into a data URL the thread shows (null: it does not show), so the parse itself
 * stays pure. Images load newest first until `imageChars` of them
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
      // Files Orbit attached ride ahead of the text as fileLine lines; they show as files, not as text. Shell commands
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
      // Gemini narrates its work in its thinking, where Claude and Codex write a line of text: a step that calls tools
      // and wrote no text shows its thinking as that text, so the thread reads the same whichever agent ran it.
      const calls = toolCallsOf(step)
      const text = responseText(step) ?? (calls.length > 0 ? thinkingText(step) : null)
      if (text) items.push({ kind: 'assistant', id, text, at })
      calls.forEach((call, i) => addToolCall(items, `${id}:${i}`, geminiToolCall(call)))
    } else if (step.type === 'GENERIC') {
      // A tool's output, and its error when it failed.
      for (const text of [step.content, step.error]) if (typeof text === 'string') toolOutputs.push(text)
    }
  }
  return { items, taskCalls: [], ...(toolOutputs.length > 0 ? { toolOutputs } : {}) }
}
