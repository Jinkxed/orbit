import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CODEX_COMMANDS, commandCall, EVERY_FOLDER_SCOPES, SLASH_NAME, type CommandListing, type CommandTarget, type ReportedCommand, type SlashCall, type SlashCommand } from '../../shared/commands'
import { errorMessage } from '../../shared/errors'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { SCRATCH } from '../../shared/thread'
import { isProvider, type Provider } from '../../shared/types'
import type { InjectSkills, ProviderAdapter } from '../providers/types'
import { parseSessionRef } from '../sessions'
import { getSetting, setSetting } from '../store/settings'
import { parseJsonObject } from '../jsonl'
import { warnOnce } from './common'
import { discover, foreignSkills, sourceOf, workspaceWorkflows, type Skill } from './discover'
import { predictClones, refreshInjection } from './inject'
import type { SettingKey } from '../../shared/settingKeys'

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
const builtinsKey = (provider: Provider): SettingKey => `commands.builtins.3.${provider}`

/** Text that could call a command at all: its first word a slash and a name, which never holds another slash (a path does). Anything else is never looked up. */
const SLASH_FIRST = new RegExp(`^\\s*/${SLASH_NAME}(?:\\s|$)`)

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
  /** The Antigravity folders (by folder and home) whose background refresh this catalog started and has not seen end. */
  private readonly refreshing = new Set<string>()
  /** When this catalog's refresh of a folder last failed: it is not started again in the background for a while. */
  private readonly failedAt = new Map<string, number>()

  // Keep just a short-lived existence hint from an actual menu or command resolution.
  private readonly hints = new Map<string, { folder: string; provider: Provider; at: number }>()

  skillHint(runId: string, provider: Provider, folder: string): boolean {
    const hint = this.hints.get(runId)
    if (!hint || provider !== hint.provider || folder !== hint.folder) return false
    const age = Date.now() - hint.at
    return age >= 0 && age < 60_000
  }

  constructor(private readonly deps: CatalogDeps) {}

  async list(target: CommandTarget, refreshPlugins = false): Promise<CommandListing> {
    if (refreshPlugins) {
      const { provider, folder, heldElsewhere } = await this.deps.resolve(target)
      if (folder && !heldElsewhere) await this.deps.adapters[provider].refreshPlugins?.()
    }
    // Ownership and the working folder can change while the marketplace request is out.
    return (await this.listing(target, false, !refreshPlugins)).listing
  }

  /**
   * The list, for the menu (`settle` false: never waits on a refresh; `stale` says Antigravity's verdicts were) or for a
   * message sent (`settle` true: stale verdicts are refreshed first, in the send's user action, so its session start
   * shares that refresh, and judged again: a skill added since is a command the moment the session would load it).
   */
  private async listing(target: CommandTarget, settle: boolean, offerPluginRefresh = false): Promise<{ listing: CommandListing; stale: boolean }> {
    const { provider, folder, runId, heldElsewhere } = await this.deps.resolve(target)
    if (runId) this.hints.delete(runId)
    if (heldElsewhere) return { listing: { commands: [], heldElsewhere: true }, stale: false }
    // A provider that takes no slash commands or skills (the dot): a message to it is text.
    if (!PROVIDER_TRAITS[provider].commands) return { listing: { commands: [], heldElsewhere: false }, stale: false }
    const adapter = this.deps.adapters[provider]
    // Copilot reports commands per session. The adapter filters the list before use and
    // unsupported slash commands become prompts, so never synthesize or cache this list.
    if (provider === 'copilot') {
      const live = await this.liveList(adapter, runId)
      const commands = (live ?? []).filter(c => !c.terminal).map(({ name, description }): SlashCommand =>
        ({ name, description, source: provider, firstWord: true }))
      return { listing: { commands, heldElsewhere: false }, stale: false }
    }
    const home = this.deps.home ?? homedir()
    const saved = savedBuiltins(this.deps.db, provider)
    // A foreign skill named like a built-in is never offered or injected: the built-in wins (K4).
    const builtin = namesOf(provider, saved)
    // Read together: a live Codex list refreshes the folder's injection, which shares this discovery in one action.
    const [skills, live, workflows] = await Promise.all([
      folder ? discover(folder, home) : [],
      this.liveList(adapter, runId),
      provider === 'gemini' && folder ? workspaceWorkflows(folder, home) : new Set<string>(),
    ])
    let terminal = new Set(saved.terminal)
    const reported = live ?? (await this.folderList(adapter, folder))
    const commands: SlashCommand[] = []
    let stale = false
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
      commands.push(...offered.map((c) => labeled(provider, c, where.get(c.name) ?? 'builtin')))
    } else {
      const own = skills.filter((s) => s.source.natives.includes(provider))
      let foreign = foreignSkills(provider, skills, builtin)
      if (provider === 'gemini' && folder) ({ skills: foreign, stale } = await this.cloned(folder, home, foreign, settle))
      commands.push(...[...own, ...foreign].map((s) => ({ name: s.name, description: s.description, source: sourceOf(s, provider) })))
      // Ones named like a workspace workflow are left out (Antigravity's).
      const kept = saved.commands.filter((c) => !workflows.has(c.name))
      commands.push(...kept.map((c) => labeled(provider, c, 'builtin')))
    }
    const seen = new Set<string>()
    const listing: CommandListing = {
      commands: commands.filter((c) => !terminal.has(c.name) && !seen.has(c.name) && seen.add(c.name)),
      heldElsewhere: false,
    }
    if (offerPluginRefresh && folder && adapter.refreshPlugins) listing.canRefreshPlugins = true
    if (runId && folder && !stale && listing.commands.some(c => c.source !== 'builtin' && c.source !== 'orbit')) {
      this.hints.set(runId, { folder, provider, at: Date.now() })
      if (this.hints.size > 128) this.hints.delete(this.hints.keys().next().value!)
    }
    return { listing, stale }
  }

  /**
   * The command a message calls, against the list the menu shows; null for text, a path, or an unknown `/word`. A name
   * not on it while Antigravity's verdicts are stale is looked up again once they are refreshed (listing's `settle`), so
   * a skill added since the menu opened is a command if the session will load it; any other message waits on nothing.
   */
  async call(target: CommandTarget, text: string): Promise<SlashCall | null> {
    if (!SLASH_FIRST.test(text)) return null
    const shown = await this.listing(target, false)
    const call = commandCall(text, shown.listing.commands)
    return call || !shown.stale ? call : commandCall(text, (await this.listing(target, true)).listing.commands)
  }

  /**
   * Of the other providers' skills (`found`), the ones an Antigravity session in `folder` would load: they are clones
   * with caps (count and size), so only those the last refresh's verdicts say a session would hold (predictClones), never
   * walking a tree. When those verdicts are stale (a skill new or moved, one removed), the menu starts a refresh in the
   * background and does not wait for it: the first open after it ends offers what it cloned. A send (`settle`) runs the
   * refresh in its own user action, so the session start shares it (onePerAction), waits for it, and judges again.
   */
  private async cloned(folder: string, home: string, found: Skill[], settle: boolean): Promise<{ skills: Skill[]; stale: boolean }> {
    const key = `${folder}\0${home}`
    try {
      const predicted = await predictClones(folder, found)
      if (!predicted.stale) return predicted
      if (!settle) {
        if (!this.refreshing.has(key) && Date.now() - (this.failedAt.get(key) ?? -Infinity) >= RETRY_MS) {
          this.refreshing.add(key)
          void this.refresh(key, folder, home).finally(() => this.refreshing.delete(key))
        }
        return predicted
      }
      await this.refresh(key, folder, home)
      return { skills: (await predictClones(folder, found)).skills, stale: false }
    } catch (err) {
      // The rest of the menu (the provider's own skills and built-ins) is still offered.
      console.warn(couldNotPrepare(folder, err))
      return { skills: [], stale: false }
    }
  }

  /**
   * Refreshes the folder's Antigravity clones, started from a resolved promise so a throw before its first await is a
   * failure like any other; never rejects. A failure is said, and the menu starts none again in the background for RETRY_MS.
   */
  private async refresh(key: string, folder: string, home: string): Promise<void> {
    try {
      await Promise.resolve().then(() => refreshInjection('gemini', folder, home, () => builtinNames(this.deps.db, 'gemini')))
      this.failedAt.delete(key)
    } catch (err) {
      this.failedAt.set(key, Date.now())
      console.warn(couldNotPrepare(folder, err))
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

/**
 * A reported command as the menu offers it, from `source`, marked firstWord when it runs only as a message's first
 * word: one of Codex's own (CODEX_COMMANDS; every other command Codex lists is a skill, which it loads from anywhere
 * in a message), or another CLI's built-in, but for a plugin's skill, which Claude Code names `plugin:skill` and its
 * model takes up from anywhere. A skill Orbit found on disk is never one.
 */
function labeled(provider: Provider, c: Pick<ReportedCommand, 'name' | 'description'>, source: SlashCommand['source']): SlashCommand {
  const firstWord = source === 'builtin' && (provider === 'codex' ? CODEX_COMMANDS.some((k) => k.name === c.name) : !c.name.includes(':'))
  return { name: c.name, description: c.description, source, ...(firstWord ? { firstWord } : {}) }
}

/** How long after a failed refresh of an Antigravity folder the menu starts none again. */
const RETRY_MS = 60_000
const couldNotPrepare = (folder: string, err: unknown): string => `[orbit] could not prepare the Antigravity skills for ${folder}: ${errorMessage(err)}`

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
  if (isProvider(t['provider']) && text(t['folder']) && (isAbsolute(t['folder']) || t['folder'] === SCRATCH)) return { provider: t['provider'], folder: t['folder'] }
  throw new Error('Invalid command target')
}
