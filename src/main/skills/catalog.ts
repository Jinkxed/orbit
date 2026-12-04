import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CODEX_COMMANDS, commandCall, EVERY_FOLDER_SCOPES, type CommandListing, type CommandTarget, type ReportedCommand, type SlashCall, type SlashCommand } from '../../shared/commands'
import { errorMessage } from '../../shared/errors'
import { isProvider, type Provider } from '../../shared/types'
import type { InjectSkills, ProviderAdapter } from '../providers/types'
import { parseSessionRef } from '../sessions'
import { getSetting, setSetting } from '../store/settings'
import { parseJsonObject } from '../jsonl'
import { warnOnce } from './common'
import { discover, foreignSkills, sourceOf, workspaceWorkflows, type Skill } from './discover'
import { refreshInjection } from './inject'

/** What a command target names: its provider and working folder, its run when it has one, and whether another app holds it live. */
export interface ResolvedTarget {
  provider: Provider
  /** The working folder; empty when Orbit does not know it (only the global skills apply then). */
  folder: string
  runId: string | null
  heldElsewhere: boolean
}

export interface CatalogDeps {
  db: DatabaseSync
  adapters: Record<Provider, ProviderAdapter>
  resolve(target: CommandTarget): Promise<ResolvedTarget>
  /** The home folder global skills are read from; tests pass a temp one. */
  home?: string
}

/** The built-ins a provider last reported (no live list needs them then), and the terminal-only names it never offers. */
interface Builtins {
  commands: ReportedCommand[]
  terminal: string[]
}
/**
 * Where a provider's built-ins are saved. The 3 is the rule that keeps only commands known to apply in every folder
 * (EVERY_FOLDER_SCOPES, R7): commands saved under an earlier key may hold a repo's or a plugin's, so those keys are not read.
 */
const builtinsKey = (provider: Provider): string => `commands.builtins.3.${provider}`

/** Text that could call a command at all: its first word a slash and a name, which never holds another slash (a path does). Anything else is never looked up. */
const SLASH_FIRST = /^\s*\/[^\s/]+(?:\s|$)/

/**
 * The commands the composer's `/` menu offers for a target, and whether a message calls one. A session another app
 * holds live offers none, and says so (heldElsewhere), apart from a target that simply has none. A live process's own
 * list (or, before a Codex session starts, Codex's list for the folder) is labeled by where each skill lives (else
 * Built-in); it holds every skill the CLI will load, injected ones included, and leaves out those it disabled. Without
 * one, the skills discovered for the folder (the provider's own and those only another reads) and the built-ins kept.
 * What a CLI reports as applying in every folder is kept as a built-in, per provider, for when no process runs (Claude's
 * own, the user's and synced commands, EVERY_FOLDER_SCOPES): never a project's, a plugin's, an MCP prompt or an unknown
 * scope, nor (Antigravity) a workspace's workflow or skill; Codex's built-ins are
 * Orbit's table of its commands, which its lists carry. Terminal-only commands are never offered.
 */
export class CommandCatalog {
  constructor(private readonly deps: CatalogDeps) {}

  async list(target: CommandTarget): Promise<CommandListing> {
    const { provider, folder, runId, heldElsewhere } = await this.deps.resolve(target)
    if (heldElsewhere) return { commands: [], heldElsewhere: true }
    const adapter = this.deps.adapters[provider]
    const home = this.deps.home ?? homedir()
    const saved = savedBuiltins(this.deps.db, provider)
    // A foreign skill named like a built-in is never offered or injected: the built-in wins (K4).
    const builtin = namesOf(provider, saved)
    // Read together: a live Codex list refreshes the folder's injection, which shares this discovery in one action, and
    // with no live list the skills only other providers read are made ready meanwhile (Antigravity's clones). Codex's
    // are only needed when its folder list fails, so they wait for that (below).
    const discovered = folder ? discover(folder, home) : Promise.resolve([])
    const listed = this.liveList(adapter, runId)
    const [skills, live, workflows, ready] = await Promise.all([
      discovered,
      listed,
      provider === 'gemini' && folder ? workspaceWorkflows(folder, home) : new Set<string>(),
      listed.then((l) => (l || provider === 'codex' ? null : this.foreign(provider, folder, discovered, home, builtin))),
    ])
    let terminal = new Set(saved.terminal)
    const reported = live ?? (await this.folderList(adapter, folder))
    const commands: SlashCommand[] = []
    if (reported) {
      // Labeled where the provider loads each skill from: its own, then the foreign ones it is given (never one named
      // like a built-in, so a built-in reported beside them stays one).
      const where = new Map<string, SlashCommand['source']>()
      const loaded = [...skills.filter((s) => s.source.natives.includes(provider)), ...foreignSkills(provider, skills, builtin)]
      for (const skill of loaded) if (!where.has(skill.name)) where.set(skill.name, sourceOf(skill, provider))
      // The latest report that says which commands are terminal-only says so whole (K2), none included (M6): one it stops
      // marking is offered again. A report that has not said yet (Claude before its first turn's init) keeps the saved set.
      if (reported.some((c) => c.terminal !== undefined)) terminal = new Set(reported.filter((c) => c.terminal).map((c) => c.name))
      const offered = reported.filter((c) => !terminal.has(c.name))
      if (provider !== 'codex') {
        const own = offered.filter((c) => !where.has(c.name) && (!c.scope || EVERY_FOLDER_SCOPES.has(c.scope)) && !workflows.has(c.name))
        this.save(provider, { commands: own.map(({ name, description }) => ({ name, description })), terminal: [...terminal] })
      }
      commands.push(...offered.map((c) => ({ name: c.name, description: c.description, source: where.get(c.name) ?? ('builtin' as const) })))
    } else {
      const own = skills.filter((s) => s.source.natives.includes(provider))
      const foreign = ready ?? foreignSkills(provider, skills, builtin)
      commands.push(...[...own, ...foreign].map((s) => ({ name: s.name, description: s.description, source: sourceOf(s, provider) })))
      // Ones named like a workspace workflow are left out (Antigravity's).
      const kept = saved.commands.filter((c) => !workflows.has(c.name))
      commands.push(...kept.map((c) => ({ name: c.name, description: c.description, source: 'builtin' as const })))
    }
    const seen = new Set<string>()
    return { commands: commands.filter((c) => !terminal.has(c.name) && !seen.has(c.name) && seen.add(c.name)), heldElsewhere: false }
  }

  /** The command a message calls, against the same list the menu shows; null for text, a path, or an unknown `/word`. */
  async call(target: CommandTarget, text: string): Promise<SlashCall | null> {
    if (!SLASH_FIRST.test(text)) return null
    return commandCall(text, (await this.list(target)).commands)
  }

  /**
   * The other providers' skills a session in `folder` would load. Antigravity's are clones with caps (count and size),
   * so its folder is brought up to date and only what it holds is offered; one that cannot be is said, and none offered.
   */
  private async foreign(provider: Provider, folder: string, skills: Promise<readonly Skill[]>, home: string, builtin: readonly string[]): Promise<Skill[]> {
    if (provider !== 'gemini' || !folder) return foreignSkills(provider, await skills, builtin)
    try {
      return (await refreshInjection('gemini', folder, home, () => builtinNames(this.deps.db, 'gemini'))).skills
    } catch (err) {
      console.warn(`[orbit] could not prepare the Antigravity skills for ${folder}, so none from other providers are offered: ${errorMessage(err)}`)
      return []
    }
  }

  /** The live process's list; null when none runs or it cannot be read (said so: the menu falls back to what it knows). */
  private async liveList(adapter: ProviderAdapter, runId: string | null): Promise<ReportedCommand[] | null> {
    if (!runId || !adapter.commands) return null
    return adapter.commands(runId).catch((err: unknown) => {
      console.warn(`[orbit] ${adapter.provider} did not report its commands for run ${runId}: ${errorMessage(err)}`)
      return null
    })
  }

  /** Codex's list for a folder with no session (its server is always up; '' when none is known); null for the others, or when it fails (said so). */
  private async folderList(adapter: ProviderAdapter, folder: string): Promise<ReportedCommand[] | null> {
    if (!adapter.folderCommands) return null
    return adapter.folderCommands(folder).catch((err: unknown) => {
      console.warn(`[orbit] ${adapter.provider} did not list the commands for ${folder}: ${errorMessage(err)}`)
      return null
    })
  }

  /** Keeps a provider's built-ins as last reported; written only when they changed. */
  private save(provider: Provider, builtins: Builtins): void {
    const value = JSON.stringify(builtins)
    if (getSetting(this.deps.db, builtinsKey(provider)) !== value) setSetting(this.deps.db, builtinsKey(provider), value)
  }
}

/** Saved built-ins, and whether the provider has reported a usable command list (Codex's table always counts as one). */
type Saved = Builtins & { reported: boolean }

/** The built-ins a provider last reported, as saved (Codex: Orbit's table of its commands, never saved). */
function savedBuiltins(db: DatabaseSync, provider: Provider): Saved {
  if (provider === 'codex') return { commands: CODEX_COMMANDS.map(({ name, description }) => ({ name, description })), terminal: [], reported: true }
  const raw = getSetting(db, builtinsKey(provider))
  if (!raw) return { commands: [], terminal: [], reported: false }
  const parsed = parseJsonObject<Partial<Builtins>>(raw)
  if (!parsed) warnOnce(`builtins\0${provider}\0${raw}`, `the saved ${provider} built-in commands do not read, so none are offered`)
  // Only a usable command list is a report: a record without one keeps Claude's seed.
  const commands = Array.isArray(parsed?.commands) ? parsed.commands : null
  return { commands: commands ?? [], terminal: Array.isArray(parsed?.terminal) ? parsed.terminal : [], reported: commands !== null }
}

/**
 * Claude Code's own commands, as claude 2.1.319's initialize listed them (probed 2026-12-03 in a temp folder: every
 * command with no scope label, plugin or MCP name), so a foreign skill never shadows one on a fresh install (M1). Only
 * a seed: once Claude's own list is saved, that list alone decides (N2).
 */
const CLAUDE_BUILTINS: readonly string[] = [
  '__remote-workflow', 'advisor', 'agents', 'auto-mode-setup', 'autocompact', 'batch', 'claude-api', 'clear', 'code-review', 'color',
  'compact', 'config', 'context', 'dataviz', 'debug', 'design', 'design-consent', 'design-revoke', 'design-sync', 'doctor', 'effort',
  'extra-usage', 'fast', 'fewer-permission-prompts', 'focus', 'goal', 'heapdump', 'import', 'init', 'insights', 'list-agents', 'loop',
  'mcp', 'model', 'output-style', 'plugin-authoring', 'recap', 'reload-plugins', 'reload-skills', 'rename', 'run',
  'run-skill-generator', 'schedule', 'security-review', 'simplify', 'skill-doctor', 'team-onboarding', 'update-config', 'usage',
  'usage-credits', 'verify', 'workflow-authoring', 'workflow-launch-exec',
]

/** Every name a provider has as a built-in command (terminal-only ones too) in what it saved; Claude's seed until it reported. */
const namesOf = (provider: Provider, { commands, terminal, reported }: Saved): string[] => [
  ...(provider === 'claude' && !reported ? CLAUDE_BUILTINS : []),
  ...commands.map((c) => c.name),
  ...terminal,
]

/** Every name a provider has as a built-in command (terminal-only ones too), as last reported; Codex: its commands. */
export function builtinNames(db: DatabaseSync, provider: Provider): string[] {
  return namesOf(provider, savedBuiltins(db, provider))
}

/**
 * The injection a provider's sessions load (each adapter's injectSkills): the folder's skills only other providers
 * read, less any named like one of the provider's built-ins (builtinNames), which would shadow it.
 */
export const skillInjector =
  (db: DatabaseSync, provider: Provider, home: string = homedir()): InjectSkills =>
  (folder) =>
    refreshInjection(provider, folder, home, () => builtinNames(db, provider))

/** A command target from the renderer, checked and rebuilt from its known fields alone. Throws on anything else. */
export function parseCommandTarget(v: unknown): CommandTarget {
  const t = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const text = (x: unknown): x is string => typeof x === 'string' && x !== ''
  if ('session' in t) return { session: parseSessionRef(t['session']) }
  if (text(t['runId'])) return { runId: t['runId'] }
  if (text(t['goalId']) && isProvider(t['provider'])) return { goalId: t['goalId'], provider: t['provider'] }
  if (isProvider(t['provider']) && text(t['folder']) && isAbsolute(t['folder'])) return { provider: t['provider'], folder: t['folder'] }
  throw new Error('Invalid command target')
}
