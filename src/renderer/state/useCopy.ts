import { useEffect, useState } from 'react'

/**
 * Copies text to the clipboard on `copy()`; `copied` says how the last copy of the current `text` went ('yes' or
 * 'failed'), null before one: a copy of an earlier text (a link since changed) says nothing of this one.
 */
export function useCopy(text: string, clearAfterMs?: number): { copied: 'yes' | 'failed' | null; copy(): void } {
  const [last, setLast] = useState<{ text: string; result: 'yes' | 'failed' } | null>(null)
  useEffect(() => {
    if (!last || !clearAfterMs) return
    const timer = setTimeout(() => setLast(null), clearAfterMs)
    return () => clearTimeout(timer)
  }, [last, clearAfterMs])
  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => setLast({ text, result: 'yes' }),
      () => setLast({ text, result: 'failed' }),
    )
  }
  return { copied: last?.text === text ? last.result : null, copy }
}
