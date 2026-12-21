/**
 * Whether the user's own words asked for a managed agent request, so it applies without a separate click
 * (docs/managed-session-actions.md). Like a model name in a handoff (docs/cross-provider-handoffs.md), the words are
 * the approval, and the agent still decides which agent they meant. `asking` is what the user typed in Orbit's
 * composer: the message that began the turn and, when it only reaffirms ("yes, do it"), the message right before it
 * (UserWords.texts). Agent text, tool results and other sessions' messages never reach here.
 */
import type { ManagedAction, ManagedRequest } from '../../shared/managedRuns'

const DAYS = '(?:mon|tues|wednes|thurs|fri|satur|sun)days?|weekdays?|weekends?|weekly|daily|nightly|hourly|every'
const TIME = '\\d{1,2}(?::\\d{2})?\\s?(?:am|pm)\\b|\\bat \\d{1,2}(?::\\d{2})?\\b|\\b(?:morning|evening|night|noon|midnight)'

/** Words that set a schedule's timing: they ask for the schedule to run as well as to be set up. */
const SCHEDULE = new RegExp(`\\b(?:${DAYS})\\b|${TIME}|\\bschedul`, 'iu')

const ASKS: Record<ManagedAction, RegExp> = {
  configure: new RegExp(`\\b(?:set(?:\\s+\\w+)?\\s+up|configure|settings?|move|switch it to|model|effort|cadence)\\b|${SCHEDULE.source}`, 'iu'),
  approve: /\b(?:approve|approved|accept|looks good|lgtm|ship it)\b/iu,
  enable: /\b(?:enable|activate|resume|unpause|re-?start|switch\b[^.!?\n]{0,30}\bon|turn\b[^.!?\n]{0,30}\bon)\b/iu,
  pause: /\b(?:pause|disable|suspend|deactivate|stop|halt|switch\b[^.!?\n]{0,30}\boff|turn\b[^.!?\n]{0,30}\boff)\b/iu,
  run_now: /\b(?:run|rerun|re-run|kick off|trigger|fire off|start)\b[^.!?\n]{0,40}\b(?:now|right away|immediately|again|once)\b|\b(?:run|rerun|re-run)\s+(?:it|this|that|them)\b/iu,
  revise: /\b(?:instructions?|prompt|revise|rewrite|reword|tell it to|have it|change what|update what|edit)\b/iu,
  rename: /\b(?:rename|re-name|call it|name it|retitle|change (?:its|the) name)\b/iu,
  archive: /\b(?:archive|delete|remove|retire|trash|get rid of)\b/iu,
  detach: /\b(?:detach|reset|start over|fresh (?:session|conversation|start)|new (?:session|conversation))\b/iu,
}

/** Asks for the agent to work in another project. */
const MOVES = /\b(?:move|relocate|transfer|point it at|switch it to)\b/iu

/** Asks for another agent's schedule to stop in favor of this one. */
const REPLACES = /\b(?:replace|instead|swap|switch over|in place of)\b/iu

/** Words that point at an agent: a pronoun, or what people call one. */
const TARGET = /\b(?:it|them|those|these|(?:this|that)(?=\s*(?:[.!?,;:]|$|one\b))|agents?|schedules?|checks?|jobs?|automations?|routines?|bots?)\b/iu
/** Actions that delete, reset or start runs: the words must point the verb at an agent, not merely contain it. */
const POINTED: ReadonlySet<ManagedAction> = new Set(['archive', 'run_now', 'enable', 'detach'])
/** How far after the verb the words may point at the agent. */
const POINT_WORDS = 4

/** Whether `pattern` matches in `text` with an agent (TARGET, or the agent's `name`) in it or right after it. */
function pointedAt(text: string, pattern: RegExp, name: string): boolean {
  for (const match of text.matchAll(new RegExp(pattern.source, 'giu'))) {
    const end = match.index + match[0].length
    const after = text.slice(end).split(/\s+/u).filter(Boolean).slice(0, POINT_WORDS).join(' ')
    if (TARGET.test(`${match[0]} ${after}`)) return true
    if (name && text.slice(end, end + name.length + 16).toLowerCase().includes(name)) return true
  }
  return false
}

/** Whether `asking` asked for everything `request` would do. */
export function userAskedFor(
  asking: readonly string[], request: Pick<ManagedRequest, 'action' | 'enable' | 'replace' | 'moveFrom'> & { draft?: ManagedRequest['draft'] },
): boolean {
  const said = (pattern: RegExp) => asking.some((text) => pattern.test(text))
  const name = request.draft?.definition.name.trim().toLowerCase() ?? ''
  const asked = POINTED.has(request.action)
    ? asking.some((text) => pointedAt(text, ASKS[request.action], name))
    : said(ASKS[request.action])
  if (!asked) return false
  // Enabling a schedule starts runs, so a configure that enables needs words asking for runs: an enable or a timing.
  if (request.action === 'configure' && request.enable && !said(ASKS.enable) && !said(SCHEDULE)) return false
  // A move puts the agent to work in another project: a schedule's timing words do not ask for that.
  if (request.moveFrom && !said(MOVES)) return false
  // A replacement pauses another agent's schedule: the user must have asked for that too.
  if (request.replace && !said(REPLACES) && !said(ASKS.pause)) return false
  return true
}
