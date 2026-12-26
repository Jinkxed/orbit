import type { DatabaseSync } from 'node:sqlite'
import type { UserMessage } from '../../shared/attachments'
import { CAPABILITY_VERSION } from '../../shared/capabilities'
import { CAPABILITY_NOTICE, protectQuotedNotice } from '../../shared/orbitContext'
import { joinParagraphs } from '../../shared/text'
import { isAcpProvider, isCliProvider, type Run } from '../../shared/types'
import type { OutgoingMessage } from '../providers/types'
import { getSetting, setSetting } from '../store/settings'
import { providerCommand } from './delegation'

export const capabilityRunKey = (id: string) => `capabilities.run.${id}` as const

/** Protect literal quotes before adding any provider context. Native commands keep their exact arguments. */
export function providerCopy(run: Run, message: UserMessage): UserMessage {
  return (run.provider === 'codex' || isAcpProvider(run.provider)) && !providerCommand(run, message)
    ? protectQuotedNotice(message) : message
}

/** A steer can arrive before the preceding start or send resolves. Only one carries the update. */
export class CapabilityUpdates {
  private readonly pending = new Set<string>()

  /** A fresh CLI gets the current instructions at launch. Older Orbit runs may have no mark at all. */
  async deliver<T>(
    db: DatabaseSync, run: Run, message: UserMessage, mode: 'launch' | 'send', dispatch: (prompt: OutgoingMessage) => Promise<T>,
  ): Promise<T> {
    if (run.origin !== 'orbit' || !isCliProvider(run.provider) || this.pending.has(run.id)) return dispatch(message)
    const key = capabilityRunKey(run.id)
    const version = CAPABILITY_VERSION
    if (mode === 'send' && (providerCommand(run, message) || getSetting(db, key) === version)) return dispatch(message)

    this.pending.add(run.id)
    const finish = (accepted: boolean) => {
      this.pending.delete(run.id)
      if (!accepted) return
      // A bookkeeping failure after delivery must never cause a resend of the user's request.
      try {
        setSetting(db, key, version)
      } catch (err) {
        console.error('[orbit] could not save the delivered capability version', err)
      }
    }
    // ACP resolves send when it queues the prompt. Keep steers from duplicating the notice until
    // the provider answers, without delaying the send or keeping the user's message in memory.
    let confirmation: Promise<boolean> | undefined
    try {
      const prompt = mode === 'launch' ? message : { ...message, text: joinParagraphs(message.text, CAPABILITY_NOTICE) }
      const result = await dispatch(isAcpProvider(run.provider)
        ? { ...prompt, deliveryResult: (accepted) => { confirmation = accepted } } : prompt)
      if (confirmation) void confirmation.then(finish, () => finish(false))
      else finish(true)
      return result
    } catch (err) {
      finish(false)
      throw err
    }
  }
}
