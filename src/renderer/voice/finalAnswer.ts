import type { SessionThread } from '../../shared/thread'
import type { VoiceAnswer } from './useTurnVoice'

/**
 * The answer turn-by-turn voice speaks: the last assistant message of the session's finished turn (one after its last
 * user message), with that user message's text (what it answers; null when no user message comes before it). Null
 * while it works, when its record cannot be read, or when the turn has no text.
 */
export function finalAnswer(data: SessionThread): VoiceAnswer | null {
  if (data.working || !data.thread) return null
  const items = data.thread.items
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'user') return null
    if (item.kind !== 'assistant') continue
    if (!item.text.trim()) return null
    for (let j = i - 1; j >= 0; j--) {
      const before = items[j]!
      if (before.kind === 'user') return { id: item.id, text: item.text, asked: before.text }
    }
    return { id: item.id, text: item.text, asked: null }
  }
  return null
}
