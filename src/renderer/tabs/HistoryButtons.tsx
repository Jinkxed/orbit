import { Button } from '@orbit/design-system'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { useEffect } from 'react'
import styles from './HistoryButtons.module.css'

interface Props {
  back: (() => void) | null
  forward: (() => void) | null
  blocked: boolean
}

export function HistoryButtons({ back, forward, blocked }: Props) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (blocked || !e.metaKey || !e.altKey || e.ctrlKey || e.shiftKey || e.isComposing || e.defaultPrevented || document.querySelector('[role="dialog"]')) return
      const action = e.code === 'BracketLeft' ? back : e.code === 'BracketRight' ? forward : null
      if (!action) return
      e.preventDefault()
      action()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [back, forward, blocked])
  return (
    <div role="group" aria-label="Visit history" className={styles.history}>
      <Button iconOnly size="sm" hierarchy="ghost" startIcon={<ArrowLeft />} aria-label="Navigate back" title="Back (⌥⌘[)" disabled={!back} onClick={() => back?.()} />
      <Button iconOnly size="sm" hierarchy="ghost" startIcon={<ArrowRight />} aria-label="Navigate forward" title="Forward (⌥⌘])" disabled={!forward} onClick={() => forward?.()} />
    </div>
  )
}
