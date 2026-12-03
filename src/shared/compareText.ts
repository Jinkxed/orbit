import { CONTEXT_OPENER, SHORT_HASH, applyRemoved, cleanItem, decisionLines, fileLines, type HandoffRemoved } from './handoffText'
import type { OpinionPacket, ReviewPacket } from './types'
import { basename } from './text'
import { safeBlock, safeLine } from './untrusted'

/**
 * The name a copied file gets on disk in a comparison folder, and the name the message gives it: one sanitized
 * line (so the two always match), never empty or a dot path.
 */
export function safeFileName(path: string): string {
  const name = safeLine(basename(path), 200)
  return name === '' || name === '.' || name === '..' ? 'file' : name
}

/** The note (Chad's own text) first, when there is one. */
const withNote = (note: string, body: string) => (note.trim() ? `${note.trim()}\n\n${body}` : body)

const TASK_CAP = 20_000

/** Task text before the fence: lines stay lines, brackets become lookalikes, and a cut is marked. */
function taskText(text: string): string {
  const block = safeBlock(text, Number.MAX_SAFE_INTEGER)
  const chars = Array.from(block)
  return chars.length > TASK_CAP ? `${chars.slice(0, TASK_CAP).join('').trimEnd()} (truncated)` : block
}

/** The second-opinion message: note, then the question as the task, then the goal's record fenced, with no answer in it. */
export function renderOpinion(p: OpinionPacket, removed: HandoffRemoved, note: string): string {
  const { decisions, files } = applyRemoved(p, removed)
  const out = [
    'Question:', taskText(p.question), '',
    p.folder === 'answered' ? 'Answer the question independently.' : 'Answer the question independently. Source files are in ./sources/.', '',
    ...CONTEXT_OPENER,
    `Goal: ${cleanItem(p.objective)}`,
    ...decisionLines(decisions),
    ...fileLines(files),
    '</orbit_context>',
  ]
  return withNote(note, out.join('\n'))
}

/**
 * The answer as stored, except that every `<` before a `/` (past any whitespace or invisible format characters such
 * as U+200B) becomes a lookalike, so no closing tag can survive in any spelling.
 */
const fencedText = (text: string): string => text.replace(/<(?=[\s\p{Cf}]*\/)/gu, '\u2039')

/**
 * A file the answered run recorded, as an answer review sends it: `name` is its copy in ./files/, or null when its
 * bytes no longer match the recorded version and it was not copied.
 */
export interface AnswerFile {
  path: string
  name: string | null
  sha256: string
}

function answerFileLines(files: AnswerFile[]): string[] {
  if (files.length === 0) return []
  return [
    '', 'Files the answer wrote (copies of the recorded versions; read them there):',
    ...files.map((f) =>
      f.name !== null
        ? `- ./files/${f.name} (SHA-256 ${f.sha256})`
        : `- ${safeFileName(f.path)} (SHA-256 ${f.sha256}): changed since the answer recorded it, not copied`,
    ),
  ]
}

/**
 * The review message: the exact answer or file version under review, and the request for numbered findings. An
 * answer review lists the files the answered run wrote, copied into ./files/.
 */
export function renderReview(p: ReviewPacket, removed: HandoffRemoved, note: string, answerFiles: AnswerFile[] = []): string {
  const { decisions } = applyRemoved({ decisions: p.decisions, files: [] }, removed)
  const out = [
    'Review the work below against this requirement:', taskText(p.requirement), '',
    ...CONTEXT_OPENER,
    `Goal: ${cleanItem(p.objective)}`,
    ...decisionLines(decisions),
  ]
  if (p.file) {
    out.push('', `Reviewed file: ./reviewed/${safeFileName(p.file.path)} (SHA-256 ${p.file.sha256.slice(0, SHORT_HASH)}). Read it there.`)
  }
  out.push(...answerFileLines(answerFiles))
  if (p.answerText !== null) out.push('', '<reviewed_answer>', fencedText(p.answerText), '</reviewed_answer>')
  out.push('</orbit_context>', '', 'List your findings as a numbered list under a line that says Findings, one finding per number.')
  return withNote(note, out.join('\n'))
}

const FINDINGS_HEADER = /^[\s#*_>-]*findings[\s*_]*(?:$|[:(.\-])/i
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/

/**
 * The items of the numbered list after a Findings line (the whole text when there is none), continuation lines
 * joined to their item, ids f1, f2, ... Text with no numbered items is one finding: the whole of it. Empty or
 * whitespace-only text has no findings.
 */
export function parseFindings(text: string): { id: string; text: string }[] {
  if (!text.trim()) return []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const header = lines.findIndex((l) => FINDINGS_HEADER.test(l))
  const body = header >= 0 ? lines.slice(header + 1) : lines
  const items: string[][] = []
  for (const line of body) {
    const m = NUMBERED.exec(line)
    if (m) items.push([m[1]!.trim()])
    else if (items.length > 0 && line.trim()) items[items.length - 1]!.push(line.trim())
  }
  const found = items.map((i) => i.join('\n').trim()).filter(Boolean)
  if (found.length === 0) return [{ id: 'f1', text: text.trim() }]
  return found.map((t, i) => ({ id: `f${i + 1}`, text: t }))
}
