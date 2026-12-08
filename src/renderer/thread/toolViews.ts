import type { ThreadToolCall } from '../../shared/thread'
import { basename, capitalize, plural } from '../../shared/text'
import { ELLIPSIS } from '../../shared/untrusted'
import type { Provider, SessionStep } from '../../shared/types'

/** What a tool call did, by the groups each app counts in its folded line. */
export type ToolKind = 'read' | 'search' | 'list' | 'edit' | 'command' | 'web' | 'agent' | 'plan' | 'other'

/** One tool call as its provider's app shows it: a verb or tool name, and what it acted on. */
export interface ToolView {
  kind: ToolKind
  label: string
  target: string
  /** The target is one file's path (a read, write or edit of it), so the row can show that file's icon. */
  file?: boolean
}

/** A known tool's view, before its target. */
type KnownTool = Omit<ToolView, 'target'>

/** Claude Code's tools by name: the group each counts in and the name its app shows. */
const CLAUDE_TOOLS: Record<string, KnownTool> = {
  Read: { kind: 'read', label: 'Read', file: true },
  NotebookRead: { kind: 'read', label: 'Read', file: true },
  Write: { kind: 'edit', label: 'Write', file: true },
  Edit: { kind: 'edit', label: 'Edit', file: true },
  MultiEdit: { kind: 'edit', label: 'Edit', file: true },
  NotebookEdit: { kind: 'edit', label: 'Edit', file: true },
  Bash: { kind: 'command', label: 'Bash' },
  BashOutput: { kind: 'command', label: 'Bash output' },
  Grep: { kind: 'search', label: 'Search' },
  Glob: { kind: 'search', label: 'Search' },
  LS: { kind: 'list', label: 'List' },
  WebFetch: { kind: 'web', label: 'Fetch' },
  WebSearch: { kind: 'web', label: 'Web search' },
  Task: { kind: 'agent', label: 'Agent' },
  Agent: { kind: 'agent', label: 'Agent' },
  TodoWrite: { kind: 'plan', label: 'Update todos' },
}

/**
 * Codex's tools by name: shell runs (classified by their command), patches, plans and the web. Its record's names, and
 * the names a run Orbit drives gives them in its events (`command`, `file change`, `web search`).
 */
const CODEX_SHELL = /^(shell|shell_command|local_shell|exec_command|container\.exec|unified_exec|bash|command)$/
const CODEX_TOOLS: Record<string, KnownTool> = {
  apply_patch: { kind: 'edit', label: 'Edited', file: true },
  // Its summary lists every file it changed, so it is not one file's.
  'file change': { kind: 'edit', label: 'Edited' },
  'web search': { kind: 'web', label: 'Searched the web' },
  update_plan: { kind: 'plan', label: 'Updated plan' },
  web_search: { kind: 'web', label: 'Searched the web' },
  web__run: { kind: 'web', label: 'Searched the web' },
  view_image: { kind: 'read', label: 'Viewed image', file: true },
}

/**
 * The Antigravity CLI's tools by the names its ACP server gives them (the record and its permission requests use the
 * same names; its headless tool list names them otherwise). Over ACP it offers only these four.
 */
const GEMINI_TOOLS: Record<string, KnownTool> = {
  read_file: { kind: 'read', label: 'Read', file: true },
  write_file: { kind: 'edit', label: 'Write', file: true },
  edit_file: { kind: 'edit', label: 'Edit', file: true },
  run_command: { kind: 'command', label: 'Run' },
}

/** A shell command's program, past a leading `cd somewhere &&` and environment assignments. */
function program(command: string): string {
  const rest = command.replace(/^\s*cd\s+\S+\s*(&&|;)\s*/, '').replace(/^(\s*\w+=\S*\s+)+/, '')
  return rest.trimStart().split(/\s+/)[0]?.replace(/^.*\//, '') ?? ''
}

const READ_PROGRAMS = new Set(['cat', 'head', 'tail', 'nl', 'less', 'more', 'bat', 'wc'])
const SEARCH_PROGRAMS = new Set(['rg', 'grep', 'ag', 'ack', 'fd', 'find', 'git-grep'])
const LIST_PROGRAMS = new Set(['ls', 'tree', 'eza', 'exa', 'pwd'])

const SHELL_LABEL = { read: 'Read', search: 'Search', list: 'List', command: 'Ran' } as const

/**
 * A Codex shell command as the Codex app shows it: reading, searching and listing commands count as exploring (Read,
 * Search, List); anything else is a command it ran.
 */
function codexShell(command: string): ToolView {
  const p = program(command)
  const kind =
    READ_PROGRAMS.has(p) || (p === 'sed' && /\s-n\s/.test(command))
      ? 'read'
      : SEARCH_PROGRAMS.has(p)
        ? 'search'
        : LIST_PROGRAMS.has(p)
          ? 'list'
          : 'command'
  return { kind, label: SHELL_LABEL[kind], target: command }
}

/** `mcp__server__tool` as `server: tool`; null for a name that is not an MCP tool's. */
function mcpLabel(name: string): string | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  return m ? `${m[1]}: ${m[2]}` : null
}

/** Each provider's tools by name. */
const KNOWN_TOOLS: Record<Provider, Record<string, KnownTool>> = { claude: CLAUDE_TOOLS, codex: CODEX_TOOLS, gemini: GEMINI_TOOLS, dot: {} }

/** A tool call as its provider's app shows it. */
export function toolView(provider: Provider, call: ThreadToolCall): ToolView {
  const target = call.summary
  if (provider === 'codex' && CODEX_SHELL.test(call.name)) return codexShell(target)
  const known = KNOWN_TOOLS[provider][call.name]
  if (known) return { ...known, target }
  return { kind: 'other', label: mcpLabel(call.name) ?? call.name, target }
}

/** The phrase each group of calls takes in a folded line. */
const PHRASE: Record<ToolKind, (n: number) => string> = {
  search: (n) => `searched for ${plural(n, 'pattern', 'patterns')}`,
  read: (n) => `read ${plural(n, 'file', 'files')}`,
  list: (n) => `listed ${plural(n, 'folder', 'folders')}`,
  edit: (n) => `edited ${plural(n, 'file', 'files')}`,
  command: (n) => `ran ${plural(n, 'command', 'commands')}`,
  web: (n) => `fetched ${plural(n, 'page', 'pages')}`,
  agent: (n) => `ran ${plural(n, 'agent', 'agents')}`,
  plan: () => 'updated todos',
  other: (n) => `used ${plural(n, 'tool', 'tools')}`,
}

/** Where the Codex app words a group its own way. */
const CODEX_PHRASE: Partial<Record<ToolKind, (n: number) => string>> = {
  web: (n) => `searched the web${n > 1 ? ` ${n} times` : ''}`,
  plan: () => 'updated the plan',
}

/** The order each app lists the groups in; Codex leads with exploring (reads, searches, listings) as one phrase. */
const CLAUDE_ORDER: ToolKind[] = ['search', 'read', 'list', 'edit', 'command', 'web', 'agent', 'plan', 'other']
const CODEX_ORDER: ToolKind[] = ['edit', 'command', 'web', 'plan', 'agent', 'other']

/**
 * The folded line for a run of tool calls, in each app's words. Claude: "Searched for 2 patterns, read 3 files, ran 1
 * command". Codex counts reads, searches and listings as exploring: "Explored 3 files, 2 searches, ran 2 commands".
 */
export function toolsSummary(provider: Provider, views: ToolView[]): string {
  const counts = new Map<ToolKind, number>()
  for (const v of views) counts.set(v.kind, (counts.get(v.kind) ?? 0) + 1)
  const n = (kind: ToolKind) => counts.get(kind) ?? 0
  const parts: string[] = []
  if (provider === 'codex') {
    const explored = [
      n('read') && plural(n('read'), 'file', 'files'),
      n('search') && plural(n('search'), 'search', 'searches'),
      n('list') && plural(n('list'), 'list', 'lists'),
    ].filter(Boolean)
    if (explored.length > 0) parts.push(`explored ${explored.join(', ')}`)
  }
  for (const kind of provider === 'codex' ? CODEX_ORDER : CLAUDE_ORDER) {
    if (n(kind) > 0) parts.push(((provider === 'codex' && CODEX_PHRASE[kind]) || PHRASE[kind])(n(kind)))
  }
  return capitalize(parts.join(', '))
}

/**
 * The one file a call acted on, by its path, or null when its target is not one: another kind of target, or a path its
 * summary cut short (oneLine's ellipsis), which has lost its file name.
 */
export const filePath = (view: ToolView): string | null => (view.file && !view.target.endsWith(ELLIPSIS) ? view.target : null)

/**
 * A step as one line in a thread's own words: its tool call's view and "Label target" (`short`: a file's name rather
 * than its path, for a card), else its line of text. Null when it holds neither. A path its summary cut short stays
 * whole rather than showing a folder's name as the file's.
 */
export function stepLine(provider: Provider, step: SessionStep | null | undefined, short = false): { view: ToolView | null; line: string } | null {
  const view = step?.tool ? toolView(provider, step.tool) : null
  if (view) {
    const path = short ? filePath(view) : null
    const target = path ? basename(path) : view.target
    return { view, line: `${view.label} ${target}`.trim() }
  }
  const text = step?.text?.trim()
  return text ? { view: null, line: text } : null
}
