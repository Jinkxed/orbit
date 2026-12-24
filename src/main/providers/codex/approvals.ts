import { trackerWrite, type TrackerWrite } from '../../tickets/trackerWrite'
import { maskCredentials } from '../../../shared/contextualReply'
import { isRecord } from '../../../shared/guards'
import type { DetailLine } from '../../../shared/pendingPrompt'
import { visible } from '../../../shared/visibleText'
import type { RequestAnswer } from '../types'
import type { ServerRequest } from './protocol/ServerRequest'
import type { ItemGuardianApprovalReviewCompletedNotification } from './protocol/v2/ItemGuardianApprovalReviewCompletedNotification'
import type { McpServerElicitationRequestResponse } from './protocol/v2/McpServerElicitationRequestResponse'
import type { ToolRequestUserInputResponse } from './protocol/v2/ToolRequestUserInputResponse'
import { isApprovalQuestionId, MCP_ELICITATION_METHOD, QUESTION_METHOD } from './requests'

/** Only these display fields leave the adapter. Connector metadata can contain account details and tool arguments. */
interface ConnectorView {
  connector?: string
  tool?: string
  message?: string
  details?: DetailLine[]
  sessionScope?: string
}

export type ConnectorApproval = { view: ConnectorView; alwaysScope?: string; trackerWrite?: TrackerWrite } & (
  | { question?: undefined }
  | { question: { id: string; allow: string; deny: string; session?: string; always?: string } }
)

const REDACTED = '[redacted]'
const SENSITIVE_FIELD = /password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|authorization|credential|cookie|sessionid/i
const CREDENTIAL_HEADER = /\b(?:proxy-authorization|authorization|set-cookie|cookie)[ \t]*:[^\r\n]*/gi
const CREDENTIAL_LABEL = /\b(?:[\w.-]+[_-])?(?:password|passwd|passphrase|secret|[\w-]*token|(?:api|access|private)[_ -]?key|authorization|credentials?|session[_ -]?id)["']?(?:\s*[:=]\s*|\s+is\s+)(?:bearer\s+|basic\s+)?(?:"(?:\\.|[^"\n])*"?|'(?:\\.|[^'\n])*'?|[^\s,;}"']+)/gi
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi
const NO_ACTION_DETAILS = { label: 'Codex provided no action details.' }

function displayText(value: unknown, limit = 800): string | undefined {
  if (typeof value !== 'string') return
  const plain = value.slice(0, 8192).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/gu, '')
  const masked = plain.replace(PRIVATE_KEY, REDACTED).replace(CREDENTIAL_HEADER, REDACTED).replace(CREDENTIAL_LABEL, REDACTED)
  const text = maskCredentials(masked)
    .replace(/data:[^\s;,]+;base64,[^\s]+/gi, '[attachment omitted]')
    .replace(/\s+/g, ' ').trim()
  return text.length > limit || value.length > 8192 ? `${text.slice(0, limit - 1)}…` : text || undefined
}

function displayDetailValue(row: Record<string, unknown>): string {
  if (!('value' in row)) return '[value unavailable]'
  // Use the wire field name for masking even when the display label is different.
  if ([row.name, row.display_name].some((name) => typeof name === 'string' &&
      (name.length > 160 || SENSITIVE_FIELD.test(name.replace(/[^\p{L}\p{N}]/gu, ''))))) return REDACTED
  const { value } = row
  if (typeof value === 'string') return displayText(value, 240) ?? (value === '' ? '""' : '[blank]')
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value)
  return '[structured value omitted]'
}

/** Copy only the provider's display rows. Structured values can hide credentials behind arbitrary keys. */
function displayDetails(raw: unknown): DetailLine[] {
  if (!Array.isArray(raw) || !raw.length) return [NO_ACTION_DETAILS]
  const details: DetailLine[] = []
  for (const row of raw.slice(0, 8)) {
    if (!isRecord(row)) continue
    const label = displayText(row.display_name, 80) ?? displayText(row.name, 80)
    if (label) details.push({ label, code: displayDetailValue(row) })
  }
  if (!details.length) return [{ label: 'Codex provided no readable action details.' }]
  if (details.length < raw.length) details.push({ label: 'Some action details were omitted.' })
  return details
}

// A policy amendment is broader than the command on the card. Only round-trip an explicit
// allow decision, with the full argv prefix (argument boundaries matter) or host on display.
export function commandGrant(available: unknown) {
  if (!Array.isArray(available)) return
  for (const option of available) {
    if (!isRecord(option)) continue
    const exec = option.acceptWithExecpolicyAmendment
    const prefix = isRecord(exec) && exec.execpolicy_amendment
    if (Array.isArray(prefix) && prefix.length && prefix.every(s => typeof s === 'string') && prefix[0].trim()) {
      return {
        scope: `Commands starting with ${visible(JSON.stringify(prefix))}`,
        decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: prefix as string[] } },
      }
    }
    const net = option.applyNetworkPolicyAmendment
    const rule = isRecord(net) && net.network_policy_amendment
    if (isRecord(rule) && rule.action === 'allow' && typeof rule.host === 'string' && rule.host.trim()) {
      return {
        scope: `Network access to ${visible(rule.host)}`,
        decision: { applyNetworkPolicyAmendment: { network_policy_amendment: { host: rule.host, action: 'allow' as const } } },
      }
    }
  }
}

/** Codex-generated connector approvals are empty forms. Arbitrary forms, URLs and verification need other UI. */
export function connectorApproval(req: ServerRequest): ConnectorApproval | undefined {
  if (req.method === MCP_ELICITATION_METHOD) {
    const { mode, _meta: meta, serverName } = req.params
    if (mode !== 'form' || !isRecord(meta) || meta.codex_approval_kind !== 'mcp_tool_call' ||
        meta.codex_requires_user_input === true) return
    const { requestedSchema: schema, message } = req.params
    if (schema?.type !== 'object' || !isRecord(schema.properties) || Object.keys(schema.properties).length ||
        (schema.required != null && (!Array.isArray(schema.required) || schema.required.length))) return
    const view = {
      connector: displayText(meta.connector_name, 120) ?? displayText(serverName, 120),
      tool: displayText(meta.tool_title, 120) ?? displayText(meta.tool_name, 120),
      message: displayText(message),
      details: displayDetails(meta.tool_params_display),
    }
    if (!view.tool && !view.message) return
    const modes = Array.isArray(meta.persist) ? meta.persist : [meta.persist]
    const app = view.details.find(row => row.label === 'App')?.code
    const scope = view.connector === 'Computer Use'
      ? `Computer Use may take other actions in ${app ?? 'this app'}`
      : `Future calls to ${view.tool ?? 'this tool'}${view.connector ? ` on ${view.connector}` : ''} may use different inputs`
    return {
      trackerWrite: trackerWrite(meta.tool_name, { server: serverName, connector: meta.connector_name, input: meta.tool_params }),
      view: { ...view, ...(modes.includes('session') ? { sessionScope: scope } : {}) },
      ...(modes.includes('always') ? { alwaysScope: scope } : {}),
    }
  }
  if (req.method === QUESTION_METHOD && req.params.questions?.length === 1) {
    const [q] = req.params.questions
    if (!q || !isApprovalQuestionId(q.id)) return
    const labels = q.options?.map((o) => o.label) ?? []
    const allow = labels.find((label) => label === 'Allow' || label === 'Accept')
    const deny = labels.find((label) => label === 'Decline' || label === 'Deny') ?? labels.find((label) => label === 'Cancel')
    if (!allow || !deny) return
    const session = labels.find(label => label === 'Allow for this session')
    const always = labels.find(label => label === "Allow and don't ask me again")
    const scope = (label: string) => displayText(q.options?.find(o => o.label === label)?.description)
      ?? 'Future calls to this tool may use different inputs'
    return {
      view: { message: displayText(q.question), details: [NO_ACTION_DETAILS], ...(session ? { sessionScope: scope(session) } : {}) },
      question: { id: q.id, allow, deny, ...(session ? { session } : {}), ...(always ? { always } : {}) },
      ...(always ? { alwaysScope: scope(always) } : {}),
    }
  }
}

export function elicitationReply(allow: boolean): McpServerElicitationRequestResponse {
  return { action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null }
}

export function connectorApprovalReply(req: ConnectorApproval, answer: RequestAnswer): McpServerElicitationRequestResponse | ToolRequestUserInputResponse {
  if (answer.kind !== 'approval') throw new Error('A connector needs an approval decision')
  const q = req.question
  const persist = answer.decision === 'acceptForSession' ? 'session' : answer.decision === 'acceptAlways' ? 'always' : null
  if (persist && !(persist === 'session' ? req.view.sessionScope : req.alwaysScope)) {
    throw new Error('Codex did not offer this approval duration')
  }
  const allow = answer.decision === 'accept'
  if (q) {
    const label = persist ? q[persist] : allow ? q.allow : q.deny
    if (!label) throw new Error('Missing connector choice')
    return { answers: { [q.id]: { answers: [label] } } }
  }
  // Match Codex's message-only form responses (mcp_server_elicitation.rs): no form fields,
  // and exactly one advertised persistence mode in the response metadata.
  return persist ? { action: 'accept', content: null, _meta: { persist } } : elicitationReply(allow)
}

const outcomes = {
  approved: 'approved', denied: 'denied', timedOut: 'timed out while reviewing', aborted: 'was canceled while reviewing',
} as const
const actions = {
  command: 'a command', execve: 'a command', writeStdin: 'command input',
  applyPatch: 'file changes', networkAccess: 'network access', requestPermissions: 'extra permissions',
} as const

export function autoReviewNotice(params: ItemGuardianApprovalReviewCompletedNotification): string | undefined {
  const { review, action } = params
  if (!review || !Object.hasOwn(outcomes, review.status)) return
  const outcome = outcomes[review.status as keyof typeof outcomes]
  const connector = action?.type === 'mcpToolCall' ? displayText(action.connectorName, 120) ?? displayText(action.server, 120) : undefined
  const tool = action?.type === 'mcpToolCall' ? displayText(action.toolTitle, 120) ?? displayText(action.toolName, 120) : undefined
  const subject = action?.type === 'mcpToolCall'
    ? (tool ? `the tool ${tool}${connector ? ` in ${connector}` : ''}` : `a connector action${connector ? ` in ${connector}` : ''}`)
    : action && Object.hasOwn(actions, action.type) ? actions[action.type as keyof typeof actions] : 'an action'
  const reason = displayText(review.rationale)
  return `Codex automatic review ${outcome} ${subject}.${reason ? ` ${reason}` : ''}`
}
