import { isRecord } from '../../../shared/guards'
import { GEMINI_PERMISSION_METHOD, geminiOption } from '../../../shared/pendingPrompt'
import type { RequestAnswer } from '../types'
import { object } from './protocol'

export const PERMISSION_METHOD = GEMINI_PERMISSION_METHOD
export const FORM_METHOD = 'elicitation/create'

export interface RequestView {
  kind: 'approval' | 'question'
  prompt: unknown
  cancel: unknown
  reply(answer: RequestAnswer): unknown
}

const cancelled = { outcome: { outcome: 'cancelled' } }
const selected = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } })

export function approval(params: Record<string, unknown>, tools?: ReadonlyMap<string, { summary: string }>): RequestView | null {
  const call = object(params.toolCall)
  if (typeof call.toolCallId !== 'string' || !call.toolCallId || typeof call.title !== 'string') return null
  // Copilot can omit the connector prefix from a permission title. Only use evidence on this exact call.
  const full = tools?.get(call.toolCallId)?.summary
  const toolCall = full?.endsWith('-' + call.title) ? { ...call, title: full } : call
  const once = geminiOption(params.options, 'allow_once')
  const deny = geminiOption(params.options, 'reject_once')
  return {
    kind: 'approval',
    prompt: { method: PERMISSION_METHOD, params: { toolCall, options: [once && { ...once, kind: 'allow_once' }].filter(Boolean) } },
    cancel: cancelled,
    reply(answer) {
      if (answer.kind !== 'approval') throw new Error('This Copilot request needs an approval decision.')
      if (answer.decision === 'decline') return deny ? selected(deny.optionId) : cancelled
      if (answer.decision !== 'accept' || !once) throw new Error('Copilot only accepts a one-time approval for this request.')
      return selected(once.optionId)
    },
  }
}

interface Field {
  key: string
  title: string
  choices: string[]
  parse(value: string): string | number | boolean
}

const SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties'])
const FIELD_KEYS = new Set(['type', 'title', 'description', 'enum', 'default', 'minLength', 'maxLength', 'minimum', 'maximum'])

/** Orbit's question control supports text and single choices. Decline forms it cannot validate or display. */
function field(key: string, raw: unknown): Field | null {
  if (!key || Object.hasOwn(Object.prototype, key) || key === 'prototype' || !isRecord(raw)) return null
  if (!Object.keys(raw).every(k => FIELD_KEYS.has(k))) return null
  const { type, title, description, minLength, maxLength, minimum, maximum } = raw
  const label = [title, description].filter(v => typeof v === 'string' && v.trim()).join(' — ') || key
  const invalid = () => new Error(`Enter a valid answer for ${key}.`)
  if (raw.enum !== undefined && (type !== 'string' || !Array.isArray(raw.enum) || !raw.enum.length ||
    !raw.enum.every(v => typeof v === 'string' && !!v && v.trim() === v) || new Set(raw.enum).size !== raw.enum.length)) return null
  if (type === 'string') {
    const choices: string[] = Array.isArray(raw.enum) ? raw.enum : []
    return { key, title: label, choices, parse(value) {
      if (!value.trim() || (choices.length && !choices.includes(value)) ||
          (typeof minLength === 'number' && [...value].length < minLength) ||
          (typeof maxLength === 'number' && [...value].length > maxLength)) throw invalid()
      return value
    } }
  }
  if (type === 'boolean') {
    return { key, title: label, choices: ['Yes', 'No'], parse(value) {
      if (value !== 'Yes' && value !== 'No') throw invalid()
      return value === 'Yes'
    } }
  }
  if (type !== 'integer' && type !== 'number') return null
  return { key, title: label, choices: [], parse(value) {
    const n = Number(value)
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) ||
        !Number.isFinite(n) || (type === 'integer' && !Number.isSafeInteger(n)) ||
        (typeof minimum === 'number' && n < minimum) ||
        (typeof maximum === 'number' && n > maximum)) throw invalid()
    return n
  } }
}

export function form(params: Record<string, unknown>): RequestView | null {
  if (params.mode !== 'form' || typeof params.message !== 'string') return null
  const schema = object(params.requestedSchema)
  if (schema.type !== 'object' || !isRecord(schema.properties) || !Object.keys(schema).every(k => SCHEMA_KEYS.has(k))) return null
  const fields = Object.entries(schema.properties).map(([key, raw]) => field(key, raw))
  if (!fields.length || fields.length > 12 || !fields.every(f => f !== null)) return null
  if (schema.required !== undefined &&
    (!Array.isArray(schema.required) || !schema.required.every(k => typeof k === 'string' && fields.some(f => f.key === k)))) return null
  return {
    kind: 'question',
    prompt: { method: FORM_METHOD, params: { questions: fields.map((f, i) => ({
      id: f.key, header: i === 0 ? params.message : '', question: f.title,
      options: f.choices.map(label => ({ label })),
    })) } },
    cancel: { action: 'cancel' },
    reply(answer) {
      if (answer.kind !== 'question') throw new Error('This Copilot request needs answers.')
      if (Object.keys(answer.answers).length !== fields.length) throw new Error('Answer each Copilot question.')
      return { action: 'accept', content: Object.fromEntries(fields.map(f => {
        const value = Object.hasOwn(answer.answers, f.key) ? answer.answers[f.key] : undefined
        if (typeof value !== 'string') throw new Error(`Answer the Copilot question for ${f.key}.`)
        return [f.key, f.parse(value)]
      })) }
    },
  }
}
