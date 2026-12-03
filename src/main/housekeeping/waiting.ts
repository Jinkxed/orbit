import { agentMessageBlock } from '../../shared/untrusted'
import type { Housekeeper, WaitingOutput } from './types'

/**
 * Whether a turn that ended with `finalMessage` waits on the person: a question or a choice written as text, which no
 * question card records. The model sees the message's end, fenced as data. A failed call is tried once more; rejects
 * when both fail, and callers log it and leave the session as it was placed.
 */
export async function judgeWaiting(housekeeper: Housekeeper, finalMessage: string): Promise<boolean> {
  const input = agentMessageBlock(finalMessage)
  // One more try: a missed judgment leaves a question unseen until the session writes again, so a passing failure
  // (a timeout while the model-call slots are busy) gets a second call.
  const once = async () => (await housekeeper.run<WaitingOutput>('waiting', input)).value.waiting
  return once().catch(once)
}
