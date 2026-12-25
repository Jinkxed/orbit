import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isRecord, isUuid } from '../../shared/guards'
import {
  hasManagedSchedule, managedEffort, managedModelError, managedSchedule, MANAGED_ACTIONS, type ManagedConfig, type ManagedConversation,
  type ManagedDraft, type ManagedModel, type ManagedRequest,
} from '../../shared/managedRuns'
import { parsePortableDefinition, type AgentDraft, type Revision } from '../../shared/portableAgents'
import type { MANAGED_TOOLS } from '../../shared/sessionToolNames'
import { isTerminal } from '../../shared/status'
import { isCliProvider, type CliProvider } from '../../shared/types'
import { tooBroad } from '../approvals/protocol'
import { managedRequests, type Pending } from '../managedRequests'
import { projectFolder, type ManagedRuns } from '../managedRuns'
import { isInside, orbitHome, realOrSelf } from '../paths'
import type { PortableAgents } from '../portableAgents'
import { belowWorktree, isProtectedFolder } from '../protectedPaths'
import { isAgentInterview } from '../sessions'
import { stmt, transaction } from '../store/db'
import { getRun } from '../store/runs'
import { resolveChildProject, userWords } from './directedChild'
import { userAskedFor } from './managedIntent'
import { waitBudgetMs } from './launch'

type Project = ReturnType<typeof projectFolder>
type Tool = keyof typeof MANAGED_TOOLS
type Proposal = Omit<Pending, 'resolve' | 'cancel' | 'cleanup' | 'expiresAt'>

const REF = ['id', 'revision', 'bindingVersion']
const REQUEST_LIFETIME_MS = 30 * 60_000
const asManaged = (draft: AgentDraft): ManagedDraft | null =>
  draft.definition.schemaVersion === 2 && !draft.imported
    ? { id: draft.id, revision: draft.revision, definition: draft.definition } : null

const accepted = (view: ManagedRequest) =>
  'Request accepted and applied.' + (view.proposed ? ' Saved revision ' + view.proposed.revision + '.' : '')

function only(args: Record<string, unknown>, keys: readonly string[]) {
  if (Object.keys(args).some((key) => !keys.includes(key))) throw new Error('Unexpected managed agent argument.')
}

/** The session tool can only stage a proposal. Only the native composer has access to answer(). */
export class ManagedAgentConversation {
  private readonly pending: Map<string, Pending>

  constructor(
    private readonly db: DatabaseSync,
    private readonly agents: PortableAgents,
    private readonly managed: ManagedRuns,
    private readonly home: string,
    private readonly changed: (runId: string) => void,
  ) {
    this.pending = managedRequests(db)
  }

  private caller(runId: string) {
    const run = getRun(this.db, runId)
    if (!run || run.origin !== 'orbit' || !isCliProvider(run.provider) || !run.nativeRef)
      throw new Error('Open a started Orbit session to manage agents.')
    return { folder: run.folder, provider: run.provider, ended: run.stopping || isTerminal(run.status) }
  }

  private project(folder: string): Project | null {
    try {
      const project = projectFolder(folder)
      if (!tooBroad(project.folder, realpathSync(this.home)) &&
          !isProtectedFolder(belowWorktree(project.folder.split(sep).filter(Boolean)))) return project
    } catch {
      // A missing or unreadable project has no MCP scope.
    }
    return null
  }

  private selectProject(value: unknown): Project {
    if (typeof value !== 'string' || !value.trim()) throw new Error('Choose a project folder.')
    const path = resolveChildProject(this.db, value, this.home)
    const project = this.project(path)
    if (!project || isInside(realOrSelf(orbitHome()), project.folder))
      throw new Error('Choose an accessible, unprotected project folder.')
    return project
  }

  private scoped(record: AgentDraft, runId: string, project: Project | null) {
    const draft = asManaged(record)
    if (!draft) return
    try {
      const binding = this.managed.bindingSummary(draft)
      const visible = binding
        ? binding.folder === project?.folder && binding.folderId === project.folderId
        : record.sourceRunId === runId
      if (visible)
        return { draft, updatedAt: record.updatedAt, schedule: binding?.schedule ?? null }
    } catch {
      // An unreadable binding cannot establish project scope.
    }
  }

  /** An investigation has one target. Scratch gets no project access until the user approves a repair. */
  private records(project: Project | null, scope: ReturnType<ManagedRuns['investigation']>) {
    if (!scope) return this.agents.list().drafts
    if (!scope.folderId || scope.folderId !== project?.folderId) return []
    try {
      return [this.agents.get(scope.id)]
    } catch {
      return [] // Archived or unreadable.
    }
  }

  private list(runId: string, project: Project | null, scope: ReturnType<ManagedRuns['investigation']>) {
    const names = new Map<string, number>()
    const entries = this.records(project, scope).flatMap(record => {
      const entry = this.scoped(record, runId, project)
      if (!entry) return []
      const key = entry.draft.definition.name.trim().toLowerCase()
      names.set(key, (names.get(key) ?? 0) + 1)
      return [{ ...entry, key }]
    })
    return entries.map(({ draft: { id, revision, definition }, key, updatedAt, schedule }) => ({
      id, revision, name: definition.name,
      ...(names.get(key)! > 1 && { updatedAt, preview: definition.instructions.slice(0, 160), schedule }),
    }))
  }

  private removeProposal(runId: string, requestId: string, outcome: 'accepted' | 'dismissed' | 'cancelled' | 'expired' = 'expired') {
    const request = this.pending.get(runId)
    if (!request || request.view.id !== requestId) return
    request.cleanup()
    if (outcome !== 'accepted') request.resolve('Request ' + outcome + '. No changes applied.')
    this.pending.delete(runId)
    this.changed(runId)
  }

  archive(ref: Revision) {
    this.managed.archive(ref)
    for (const [runId, { view }] of this.pending) {
      if (view.draft.id === ref.id || view.replace?.draft.id === ref.id) this.removeProposal(runId, view.id)
    }
  }

  private proposal(runId: string) {
    const request = this.pending.get(runId)
    if (request && request.expiresAt <= Date.now()) {
      this.removeProposal(runId, request.view.id)
      return undefined
    }
    return request
  }

  conversation(runId: string, requestOnly = false): ManagedConversation {
    const run = getRun(this.db, runId)
    if (!run || run.origin !== 'orbit' || !isCliProvider(run.provider)) return { drafts: [], request: null }
    const request = this.proposal(runId)?.view ?? null
    if (requestOnly) return { drafts: [], request }
    const project = this.project(run.folder)
    return {
      drafts: this.records(project, this.managed.investigation(runId)).flatMap(record => {
        const draft = record.sourceRunId === runId ? asManaged(record) : this.scoped(record, runId, project)?.draft
        return draft ? [draft] : []
      }),
      request,
    }
  }

  conversationState(runId: string, draft: Revision, observe?: Parameters<ManagedRuns['state']>[2]) {
    const run = getRun(this.db, runId)
    let project: Project | null = null
    if (run?.origin === 'orbit' && isCliProvider(run.provider)) {
      try {
        project = projectFolder(run.folder)
      } catch {
        // Native discovery still shows its source drafts; unavailable folders have no attempt history.
      }
    }
    return this.managed.state(draft, project, observe)
  }

  private scopedDraft(runId: string, project: Project | null, args: Record<string, unknown>) {
    if (!isUuid(args.id) || typeof args.revision !== 'number' || !Number.isSafeInteger(args.revision) || args.revision < 1)
      throw new Error('List managed agents and use a current agent ID and revision.')
    const outsideScope = 'This managed agent is unavailable in the session’s scope.'
    let record: AgentDraft
    try {
      record = this.agents.get(args.id)
    } catch {
      throw new Error(outsideScope)
    }
    const draft = this.scoped(record, runId, project)?.draft
    if (!draft) throw new Error(outsideScope)
    if (draft.revision !== args.revision) throw new Error('This agent changed. List managed agents again.')
    return draft
  }

  call(runId: string, tool: Exclude<Tool, 'request' | 'repair'>, args: Record<string, unknown>): string
  call(runId: string, tool: Tool, args: Record<string, unknown>, signal?: AbortSignal): string | Promise<string>
  call(runId: string, tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) {
    const run = this.caller(runId)
    if (tool === 'repair') {
      only(args, ['destinationFolder', 'enable'])
      if (run.ended) throw new Error('This turn has stopped.')
      if (typeof args.enable !== 'boolean') throw new Error('Choose whether to resume the saved schedule.')
      const caller = projectFolder(run.folder)
      const { draft, config, token, timeZone } = this.managed.folderRepair(runId, caller)
      if (args.enable && !hasManagedSchedule(config)) throw new Error('There is no saved schedule to resume.')
      const destination = this.selectProject(args.destinationFolder === undefined ? config.folder : args.destinationFolder)
      if (args.destinationFolder === undefined && destination.folder !== config.folder)
        throw new Error('The saved path now points elsewhere. Ask which project folder to use.')
      const view: ManagedRequest = {
        id: randomUUID(), action: 'configure', folderRepair: true, draft, timeZone, enable: args.enable,
        config: { ...config, folder: destination.folder },
        ...(destination.folder !== config.folder && { moveFrom: config.folder }),
      }
      return this.review(runId, run.provider, { view, caller, project: caller, destination, token }, false, signal)
    }
    const investigation = this.managed.investigation(runId)
    if (investigation && (!investigation.folderId || (tool !== 'list' && args.id !== investigation.id))) {
      if (tool === 'list') return '[]'
      throw new Error('Only the investigated agent in its verified project is available.')
    }
    // An interview can originate at home. Only a safe project can be the working folder.
    const caller = args.projectFolder === undefined ? this.project(run.folder) : projectFolder(run.folder)
    const project = args.projectFolder === undefined ? caller : this.selectProject(args.projectFolder)
    if (tool === 'list') {
      only(args, ['projectFolder'])
      return JSON.stringify(this.list(runId, project, investigation))
    }
    if (investigation && investigation.folderId !== project?.folderId)
      throw new Error('Only the investigated agent in its verified project is available.')
    if (tool !== 'request') only(args, ['id', 'revision', 'projectFolder'])
    const draft = this.scopedDraft(runId, project, args)
    const { models, binding, ...state } = this.managed.state(draft, caller)
    const bindingVersion = binding?.token ?? null
    if (tool !== 'request') {
      const { token: _token, ...settings } = binding ?? {}
      return JSON.stringify({
        id: draft.id, revision: draft.revision, name: draft.definition.name, bindingVersion,
        binding: binding ? settings : null, ...state,
        ...(tool === 'read' && { instructions: draft.definition.instructions, models }),
      })
    }

    if (run.ended) throw new Error('This turn has stopped.')
    if (!caller || !project) throw new Error('Choose an accessible project in Orbit.')
    if (args.bindingVersion !== bindingVersion) throw new Error('Run settings changed. Read the managed agent again.')
    const action = MANAGED_ACTIONS.find((value) => value === args.action)
    if (!action) throw new Error('Choose a managed agent action.')
    const fields = [...REF, 'action', 'projectFolder']
    let destination = project
    const view: ManagedRequest = { id: randomUUID(), action, draft, config: binding, timeZone: state.timeZone }
    let finishedAttempt: string | undefined
    if (action === 'revise' || action === 'rename') {
      const key = action === 'revise' ? 'instructions' : 'name'
      only(args, [...fields, key])
      const definition = parsePortableDefinition({ ...draft.definition, [key]: args[key] })
      if (definition.schemaVersion !== 2 || definition[key] === draft.definition[key]) throw new Error('Propose a change.')
      view.proposed = { id: draft.id, revision: draft.revision + 1, definition }
      view.enable = binding?.enabled
    } else if (action === 'configure') {
      only(args, [...fields, 'destinationFolder', 'provider', 'model', 'effort', 'time', 'cadence', 'days', 'cron', 'slackCheck', 'enable', 'replace'])
      if (args.enable !== undefined && typeof args.enable !== 'boolean') throw new Error('Choose whether to enable the schedule.')
      if (args.destinationFolder !== undefined) destination = this.selectProject(args.destinationFolder)
      const moving = binding && destination.folder !== binding.folder
      if (moving) {
        view.moveFrom = binding.folder
        if (state.busy) {
          if (state.runId !== runId) throw new Error('Wait for the managed session to finish before moving the agent.')
          finishedAttempt = this.managed.detachableAttempt(draft.id)
        }
      }
      const inherit = binding && (moving || !!investigation)
      const settings = inherit ? {
        provider: binding.provider, model: binding.model, time: args.cadence === 'cron' ? null : binding.time, cadence: binding.cadence,
        cron: args.cadence === undefined || args.cadence === 'cron' ? binding.cron : undefined,
        days: args.cadence === undefined || args.cadence === 'custom' ? binding.days : undefined,
        ...args,
      } : args
      view.config = this.requestConfig(settings, destination, binding, models)
      view.enable = args.enable === undefined ? !!inherit && binding.enabled : args.enable
      if (view.enable && !hasManagedSchedule(view.config)) throw new Error('Set a schedule time before enabling the schedule.')
    } else {
      only(args, action === 'enable' ? [...fields, 'replace'] : fields)
      if (!binding && action !== 'archive') throw new Error('Configure this agent in Orbit first.')
      if (action === 'enable' && (!binding?.approved || !hasManagedSchedule(binding)))
        throw new Error('Approve a revision with a schedule time first.')
      if (action === 'pause' && !binding?.enabled) throw new Error('The schedule is already paused.')
      if (action === 'run_now' && !state.canRun) throw new Error('The agent is not ready to run. Verify its state.')
      if (action === 'detach') {
        if (!binding?.approved) throw new Error('Approve this revision before detaching.')
        finishedAttempt = this.managed.detachableAttempt(draft.id)
      }
    }
    let replaceToken: string | undefined
    if (args.replace !== undefined) {
      if (investigation) throw new Error('An investigation cannot replace another agent’s schedule.')
      if (!isRecord(args.replace) || (action !== 'enable' && !view.enable))
        throw new Error('Replacement requires enabling a schedule.')
      only(args.replace, REF)
      const old = this.scopedDraft(runId, destination, args.replace)
      const previous = this.managed.state(old, caller).binding
      if (old.id === draft.id || !previous?.enabled || previous.token !== args.replace.bindingVersion)
        throw new Error('Read a different active schedule to replace.')
      view.replace = { draft: old, config: previous }
      replaceToken = previous.token
    }

    // Scheduling alone does not grant a new Slack source or remove an existing filter.
    const checkChanged = action === 'configure' && JSON.stringify(binding?.slackCheck) !== JSON.stringify(view.config?.slackCheck)
    return this.review(runId, run.provider, { view, caller, project, destination, token: bindingVersion, replaceToken, finishedAttempt }, !investigation && !checkChanged, signal)
  }

  private review(runId: string, provider: CliProvider, proposal: Proposal, allowIntent: boolean, signal?: AbortSignal) {
    if (this.proposal(runId)) throw new Error('This session already has a request. Review or dismiss it in Orbit.')
    signal?.throwIfAborted()
    const { view } = proposal
    // The user's own words in this turn asked for it: they are the approval, so it applies as a click would.
    const words = allowIntent && userWords(this.db, getRun(this.db, runId)!)
    // Interviews and investigations ask for recommendations. Always show their proposals first.
    if (words && userAskedFor(words.texts, view) && !isAgentInterview(this.db, runId)) {
      return this.apply(runId, proposal)
        .then(() => accepted(view) + ' The user asked for it in their message, so it applied without a separate review.')
    }
    const lifetime = Math.min(REQUEST_LIFETIME_MS, waitBudgetMs(provider))
    return new Promise<string>((resolve) => {
      const cancel = () => this.removeProposal(runId, view.id, 'cancelled')
      const timer = setTimeout(() => this.removeProposal(runId, view.id), lifetime).unref()
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
      }
      this.pending.set(runId, { ...proposal,
        expiresAt: Date.now() + lifetime, resolve, cancel, cleanup })
      signal?.addEventListener('abort', cancel, { once: true })
      this.changed(runId)
    })
  }

  private requestConfig(
    args: Record<string, unknown>, project: Project, binding: ManagedConfig | null,
    models: readonly ManagedModel[],
  ): ManagedConfig {
    const model = models.find((m) => m.provider === args.provider && m.id === args.model)
    if (!model) throw new Error('Choose an available provider and model.')
    // An older caller can edit timing alone. Explicit null requests the provider default.
    const savedEffort = binding?.provider === model.provider && binding.model === model.id ? binding.effort : undefined
    const effort = args.effort === undefined ? savedEffort : managedEffort(args.effort)
    const error = managedModelError(model, effort)
    if (error) throw new Error(error)
    const check = args.slackCheck === undefined ? binding?.slackCheck : args.slackCheck
    return { folder: project.folder, provider: model.provider, model: model.id, effort, ...managedSchedule(args, check) }
  }

  async answer(runId: string, requestId: string, accept: boolean) {
    const request = this.proposal(runId)
    if (!request || request.view.id !== requestId) {
      this.changed(runId)
      throw new Error('This request expired or was already answered.')
    }
    // An interrupt can fail. Leave the proposal open until the turn actually ends.
    if (accept && getRun(this.db, runId)?.stopping) throw new Error('Wait for Stop to finish before approving.')
    this.removeProposal(runId, requestId, accept ? 'accepted' : 'dismissed')
    if (!accept) return
    try {
      await this.apply(runId, request)
      request.resolve(accepted(request.view))
    } catch (error) {
      request.resolve('Request accepted but failed. Read the current state before retrying.')
      throw error
    }
  }

  private async apply(runId: string, request: Proposal) {
    const { caller, project, destination } = request
    const { draft, action, config, timeZone, proposed, enable, replace } = request.view
    const recheck = (expected: Project, current: Project | null) => {
      if (current?.folder !== expected.folder || current.folderId !== expected.folderId)
        throw new Error('The project or agent changed. Request the action again.')
    }
    const run = this.caller(runId)
    if (run.ended) throw new Error('This turn has stopped.')
    const origin = run.folder
    const configure = () => {
      const options = request.view.folderRepair ? { repairZone: timeZone } : { finishedAttempt: request.finishedAttempt }
      this.managed.configure(draft, request.token, config, destination, enable, options)
      if (destination !== project)
        stmt(this.db, 'UPDATE managed_investigations SET project_id = ?, token = NULL, scratch_id = NULL WHERE run_id = ?')
          .run(destination.folderId, runId)
    }
    if (request.view.folderRepair) {
      recheck(caller, projectFolder(origin))
      recheck(destination, this.selectProject(destination.folder))
      transaction(this.db, configure)
      return
    }
    recheck(caller, project === caller ? this.project(origin) : projectFolder(origin))
    if (project !== caller) recheck(project, this.project(project.folder))
    if (destination !== project) recheck(destination, this.project(destination.folder))
    const check = (expected: ManagedDraft, token: string | null, scope: Project) => {
      const record = this.agents.current(expected)
      if (!this.scoped(record, runId, scope) || JSON.stringify(record.definition) !== JSON.stringify(expected.definition)) throw new Error('The project or agent changed. Request the action again.')
      const state = this.managed.state(expected)
      if (state.timeZone !== timeZone || (state.binding?.token ?? null) !== token)
        throw new Error('The timezone or run settings changed. Request the action again.')
    }
    check(draft, request.token, project)
    if (proposed) this.managed.revise(draft, proposed.definition)
    else if (action === 'archive') this.archive(draft)
    else if (action === 'detach') this.managed.resetSession(draft, request.token, request.finishedAttempt)
    else if (action === 'run_now') await this.managed.runNow(draft, request.token)
    else transaction(this.db, () => {
      if (replace) {
        check(replace.draft, request.replaceToken!, destination)
        this.managed.schedule(replace.draft, request.replaceToken, false)
      }
      if (action === 'configure' || action === 'approve') configure()
      else this.managed.schedule(draft, request.token, action === 'enable')
    })
  }
}
