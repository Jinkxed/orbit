import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Copies text to the clipboard on `copy()`; `copied` says how the last copy of the current `text` went ('yes' or
 * 'failed'), null before one: a copy of an earlier text (a link since changed) says nothing of this one.
 */
export function useCopy(text: string, clearAfterMs?: number): { copied: 'yes' | 'failed' | null; copy(): void; reset(): void } {
  const [last, setLast] = useState<{ text: string; result: 'yes' | 'failed' } | null>(null)
  const attempt = useRef(0)
  const reset = useCallback(() => {
    attempt.current++
    setLast(null)
  }, [])
  useEffect(() => {
    if (!last || !clearAfterMs) return
    const timer = setTimeout(() => setLast(null), clearAfterMs)
    return () => clearTimeout(timer)
  }, [last, clearAfterMs])
  const copy = () => {
    const id = ++attempt.current
    const finish = (result: 'yes' | 'failed') => {
      if (id === attempt.current) setLast({ text, result })
    }
    navigator.clipboard.writeText(text).then(
      () => finish('yes'),
      () => finish('failed'),
    )
  }
  return { copied: last?.text === text ? last.result : null, copy, reset }
}
