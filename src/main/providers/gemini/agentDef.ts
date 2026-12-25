import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { orbitHome } from '../../paths'
import { withDeadline } from '../../timeout'
import type { SessionUpdate } from './adapter'

/**
 * An agy agent definition Orbit writes to lock a process down. agy runs a process as the agent `--agent <name>`
 * names, found under `.agents/agents/` of the process's working folder. Checked live on agy 1.5.22, 2026-12-02: with
 * `excludeDefaultComponents` and `tools` listed, the model is offered no file, shell, web, browser, subagent or MCP
 * tool beyond that list, and a read probe never returns a token file's contents. Every caller also fails a turn that
 * calls a tool anyway.
 */
export function agentMarkdown(agent: { name: string; description: string; tools: string[]; body: string }): string {
  return `---
name: ${agent.name}
description: ${agent.description}
mainAgent: true
subagent: false
hidden: true
tools: [${agent.tools.join(', ')}]
excludeDefaultComponents: true
inheritMcp: false
inheritCustomizations: false
---

${agent.body}
`
}

/** Where agy finds the agent `name` for a process working in `home`. */
export const agentPath = (home: string, name: string): string => join(home, '.agents', 'agents', `${name}.md`)

/** Writes an agent definition where a process working in `home` finds it. */
export function writeAgent(home: string, name: string, markdown: string): void {
  const path = agentPath(home, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, markdown)
}

/**
 * The agent a tool-less session (Tasks') runs as, in its own `agy acp` child. With `tools: []` only agy's own
 * background-task lister (`manage_task`, which reaches nothing) is left; an agent agy cannot find falls back to the
 * default one silently, which is why the adapter fails a turn that calls a tool.
 */
export const TOOLLESS_AGENT = 'orbit-toolless'

/** The definition behind every tool-less agent (Tasks', housekeeping's): no tools, answers from what it is sent. */
export const toollessAgentMarkdown = (name: string): string =>
  agentMarkdown({
    name,
    description: 'Orbit tool-less agent. Answers from what it is sent alone.',
    tools: [],
    body: '# Orbit\n\nYou have no tools. Answer from what you are sent alone.',
  })

/**
 * Tool-less sessions on agy 1.5.22 offer plan, grill-me and learn. On 1.6.0 they offer plan, learn and usage
 * (token and quota display). On 1.6.4 the exact set below adds conversation compaction. Each was
 * checked against the default agent. Any other command means agy fell
 * back to a wider agent, so the session fails closed; an agy update that changes this set fails loudly.
 */
export const TOOLLESS_AGENT_COMMANDS: readonly string[] = ['plan', 'grill-me', 'learn', 'usage']

/**
 * How long a new or resumed tool-less session may take to report its commands, the one place agy says which agent it
 * runs. agy reports them right after session/new, and after session/resume in a fresh child or the same one, before
 * any prompt (checked live, agy 1.5.22, 2026-12-02).
 */
export const AGENT_CHECK_MS = 5_000

const withCompaction = ['compact', 'learn', 'plan', 'usage']
function widerCommand(update: SessionUpdate): string | undefined {
  const names = (update.availableCommands ?? []).map(c => c.name)
  if (names.length === withCompaction.length && withCompaction.every(name => names.includes(name))) return
  return names.find((name): name is string => typeof name === 'string' && !TOOLLESS_AGENT_COMMANDS.includes(name))
}

/**
 * Holds one tool-less session to the tool-less agent: every commands report must offer only that agent's commands (a
 * command offered later still means a wider agent), and the session calls no tool. Its first failure sticks.
 */
export class ToollessGuard {
  private failure: Error | undefined
  private report!: () => void
  private reported = new Promise<void>((r) => (this.report = r))

  constructor(
    private messages: { wider: (command: string) => string; tool: (update: SessionUpdate) => string; unconfirmed: (ms: number) => string },
  ) {}

  /** Checks one session update; returns the failure it shows only when it is the session's first, so it is acted on once. */
  onUpdate(update: SessionUpdate): Error | undefined {
    const kind = update.sessionUpdate
    if (kind === 'available_commands_update') this.report()
    if (this.failure) return undefined
    const wider = kind === 'available_commands_update' ? widerCommand(update) : undefined
    this.failure =
      wider !== undefined ? new Error(this.messages.wider(wider))
      : kind === 'tool_call' || kind === 'tool_call_update' ? new Error(this.messages.tool(update))
      : undefined
    return this.failure
  }

  /** Throws the session's failure, if it has one. */
  assert(): void {
    if (this.failure) throw this.failure
  }

  /**
   * Resolves once agy reports the session's commands (the one place it says which agent runs) and they pass. Fails
   * closed without a report within `ms`, since agy falls back to its default agent silently, or when `gone` rejects first.
   */
  async confirmed(ms: number, gone: Promise<never>): Promise<void> {
    await withDeadline(Promise.race([this.reported, gone]), ms, this.messages.unconfirmed(ms))
    this.assert()
  }
}

/** Where the tool-less child runs by default: a folder of Orbit's own, never a project's. */
export const defaultToollessHome = (): string => join(orbitHome(), 'gemini-toolless')
