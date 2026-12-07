import { useEffect, useLayoutEffect, useRef } from 'react'
import type { KeyboardEvent } from 'react'
import { errorMessage } from '../../shared/errors'
import { shellText } from '../../shared/shell'
import type { ThreadItem } from '../../shared/thread'
import { composing } from './keys'

/**
 * Prompts typed and sent from any of Orbit's composers, oldest first, in the renderer's localStorage: what Up recalls
 * in a box that starts sessions. A thread's box recalls that session's own messages instead (threadPrompts).
 */
const STORE = 'orbit.composer.sent'
const KEEP = 200
/** Big pastes (logs, diffs) would fill the store: the oldest prompts go until it fits in about this many characters. */
const MAX_CHARS = 500_000

export function sentPrompts(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORE) ?? '[]')
    if (Array.isArray(parsed)) return parsed.filter((p): p is string => typeof p === 'string')
    console.warn('[composer] sent prompts: the saved list is damaged; starting over')
  } catch (err) {
    console.warn(`[composer] sent prompts cannot be read: ${errorMessage(err)}`)
  }
  return []
}

/** Each prompt once, at its latest place: one sent again moves to the end instead of repeating. */
const latestOnce = (prompts: readonly string[], next: string): string[] => [...prompts.filter((p) => p !== next), next]

/** Remembers a typed prompt as the newest, keeping the newest that fit the size limit (always the one just sent). */
export function recordSent(text: string): void {
  const prompt = text.trim()
  if (!prompt) return
  const all = latestOnce(sentPrompts(), prompt).slice(-KEEP)
  let from = all.length - 1
  for (let size = all[from]!.length; from > 0 && size + all[from - 1]!.length <= MAX_CHARS; ) size += all[--from]!.length
  try {
    localStorage.setItem(STORE, JSON.stringify(all.slice(from)))
  } catch (err) {
    console.warn(`[composer] sent prompt not remembered: ${errorMessage(err)}`)
  }
}

/**
 * What Chad sent a session, oldest first, each once at its latest: his messages and `!` commands in the thread, then
 * the replies still queued or held (their texts in `waiting`).
 */
export function threadPrompts(items: readonly ThreadItem[], waiting: readonly string[] = []): string[] {
  let prompts: string[] = []
  const add = (prompt: string) => {
    if (prompt) prompts = latestOnce(prompts, prompt)
  }
  for (const item of items) {
    if (item.kind === 'user') add(item.text.trim())
    else if (item.kind === 'shell' && item.command) add(shellText(item.command))
  }
  for (const text of waiting) add(text.trim())
  return prompts
}

const onFirstLine = (el: HTMLTextAreaElement) => el.selectionStart === 0 || el.value.lastIndexOf('\n', el.selectionStart - 1) === -1
const onLastLine = (el: HTMLTextAreaElement) => el.value.indexOf('\n', el.selectionEnd) === -1

/**
 * Up and Down through earlier prompts, as a shell does: Up on the box's first line shows the one before (the newest
 * first), Down on its last line the one after, and Down past the newest puts back what was typed before browsing.
 * Editing a recalled prompt makes it the new draft. `prompts` is read when browsing starts, oldest first.
 *
 * The returned handler says whether it used the key. Call it before the `/` menu's: while a recalled prompt shows, the
 * arrows stay history's even when it is a command that opens the menu; otherwise an open menu (`menuOpen`) keeps them.
 */
export function usePromptHistory(prompts: () => readonly string[], text: string, setText: (text: string) => void) {
  // While browsing: the prompts as read when it started, which one shows, and the draft it set aside.
  const browse = useRef<{ list: readonly string[]; at: number; draft: string } | null>(null)
  // Where the caret goes once a recalled prompt is in the box: before the next key can arrive, so held keys keep going.
  const caret = useRef<{ el: HTMLTextAreaElement; at: number } | null>(null)
  useLayoutEffect(() => {
    if (!caret.current) return
    caret.current.el.setSelectionRange(caret.current.at, caret.current.at)
    caret.current = null
  })
  // A box left while a recalled prompt shows puts back what was typed, so a box that keeps its draft keeps that.
  const latest = useRef({ text, setText })
  useLayoutEffect(() => {
    latest.current = { text, setText }
  })
  useEffect(
    () => () => {
      const state = browse.current
      if (state && state.list[state.at] === latest.current.text) latest.current.setText(state.draft)
    },
    [],
  )

  /** Puts `value` in the box with the caret at the start after Up and the end after Down, so the next press keeps going. */
  const show = (el: HTMLTextAreaElement, value: string, at: number) => {
    // The same text renders nothing new, so no layout effect would place the caret.
    if (value === el.value) return el.setSelectionRange(at, at)
    caret.current = { el, at }
    setText(value)
  }

  return (e: KeyboardEvent<HTMLTextAreaElement>, menuOpen = false): boolean => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false
    if (e.shiftKey || e.altKey || e.metaKey || e.ctrlKey || composing(e)) return false
    const el = e.currentTarget
    if (el.selectionStart !== el.selectionEnd) return false
    // Typed over what was recalled: that is the draft now.
    if (browse.current && browse.current.list[browse.current.at] !== text) browse.current = null
    const state = browse.current
    if (!state && menuOpen) return false

    if (e.key === 'ArrowUp') {
      if (!onFirstLine(el)) return false
      const { list, at, draft } = state ?? { list: prompts(), at: Infinity, draft: text }
      const prev = Math.min(at, list.length) - 1
      if (prev < 0) return false
      browse.current = { list, at: prev, draft }
      show(el, list[prev]!, 0)
    } else {
      if (!state || !onLastLine(el)) return false
      const next = state.at + 1
      if (next < state.list.length) {
        browse.current = { ...state, at: next }
        show(el, state.list[next]!, state.list[next]!.length)
      } else {
        browse.current = null
        show(el, state.draft, state.draft.length)
      }
    }
    e.preventDefault()
    return true
  }
}
