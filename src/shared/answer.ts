import { APPROVAL_DECISIONS } from './types'
import type { RequestAnswer } from './types'

/** Runtime check for an answer arriving over IPC, where the TypeScript type is not enforced. */
export function isValidAnswer(a: unknown): a is RequestAnswer {
  if (!a || typeof a !== 'object') return false
  const x = a as Record<string, unknown>
  if (x['kind'] === 'approval') {
    if (x['decision'] === 'acceptAlways') return typeof x['generation'] === 'string' && !!x['generation']
    return (APPROVAL_DECISIONS as readonly unknown[]).includes(x['decision'])
  }
  if (x['kind'] === 'question') {
    const answers = x['answers']
    return !!answers && typeof answers === 'object' && Object.values(answers).every((v) => typeof v === 'string')
  }
  return false
}
