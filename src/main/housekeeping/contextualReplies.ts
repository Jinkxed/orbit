import { createHash } from 'node:crypto'
import { SUGGESTED_REPLIES_KEY, housekeepingSetting } from '../../shared/housekeeping'
import type { SessionRef, Thread, ThreadItem } from '../../shared/thread'
import { sessionKey } from '../../shared/thread'
import { withoutMemoryCitation } from '../providers/codex/memoryCitation'
import type { Housekeeper } from './types'

const MAX_REPLIES = 128

const FINGERPRINT_EDGE = 2048

/** The turn boundary is checked separately. Compare bounded answer excerpts to confirm the visible item. */
function answerHash(text: string): string {
  // Previously stored Codex events can still carry the footer omitted from the visible reply.
  const answer = withoutMemoryCitation(text)
  const normalized = (part: string) => part.trim().replace(/\s+/g, ' ')
  const hash = createHash('sha256')
  if (answer.length <= FINGERPRINT_EDGE * 2) return hash.update(normalized(answer)).digest('hex')
  return hash.update(normalized(answer.slice(0, FINGERPRINT_EDGE)))
    .update('\0').update(normalized(answer.slice(-FINGERPRINT_EDGE))).digest('hex')
}

type Turn = { endSeq: number; endedAt: string | null } | { recordRevision: string | undefined; turnId?: string }
type Scope = { housekeeper: Housekeeper | null }

interface Reply {
  turn: Turn
  hash: string
  text: string
}

/** Process-local, bounded storage. A setting change or restart retires all outstanding hints. */
export class ContextualReplies {
  private replies = new Map<string, Reply>()
  private current?: Scope
  private itemHashes = new WeakMap<ThreadItem, string>()
  revision = 0

  constructor(
    private housekeeper: () => Housekeeper | null,
    readonly enabled: () => boolean = () => true,
  ) {}

  scope(): Scope {
    const housekeeper = this.housekeeper()
    if (!this.current || this.current.housekeeper !== housekeeper) {
      this.clear()
      this.current = { housekeeper }
    }
    return this.current
  }

  settingsChanged(keys: readonly string[]): void {
    const changed = keys.filter(housekeepingSetting)
    if (changed.length) this.clear(changed.some(key => key !== SUGGESTED_REPLIES_KEY))
  }

  clear(resetProvider = true): void {
    if (resetProvider) this.current = undefined
    this.revision++
    this.replies.clear()
  }

  forget(ref: SessionRef): void {
    this.replies.delete(sessionKey(ref))
  }

  keep(ref: SessionRef, turn: Turn, answer: string, text: string): void {
    this.forget(ref)
    this.replies.set(sessionKey(ref), { turn, hash: answerHash(answer), text })
    if (this.replies.size > MAX_REPLIES) this.replies.delete(this.replies.keys().next().value!)
  }

  read(ref: SessionRef, thread: Thread | null, matches: (turn: Turn) => boolean): { id: string; text: string } | undefined {
    const scope = this.current
    const reply = this.replies.get(sessionKey(ref))
    if (!reply || !thread || this.scope() !== scope || !scope?.housekeeper || !this.enabled() || !matches(reply.turn)) return
    const answer = thread?.items.findLast((item) => item.kind === 'assistant' || item.kind === 'user')
    if (answer?.kind !== 'assistant') return
    // A record read can already include a later answer while Orbit's run status still describes the previous turn.
    if ('endedAt' in reply.turn &&
      !(Date.parse(answer.at ?? '') <= Date.parse(reply.turn.endedAt ?? ''))) return
    let hash = this.itemHashes.get(answer)
    if (!hash) {
      hash = answerHash(answer.text)
      this.itemHashes.set(answer, hash)
    }
    return hash === reply.hash ? { id: answer.id, text: reply.text } : undefined
  }
}
