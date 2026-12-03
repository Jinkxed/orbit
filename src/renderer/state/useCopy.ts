import { useState } from 'react'

/** Copies text to the clipboard on `copy()`; `copied` says how the last copy went ('yes' or 'failed'), null before one. */
export function useCopy(text: string): { copied: 'yes' | 'failed' | null; copy(): void } {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)
  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => setCopied('yes'),
      () => setCopied('failed'),
    )
  }
  return { copied, copy }
}
