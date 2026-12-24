import { MANAGED_AGENTS_LABEL } from '../../shared/portableAgents'
import type { ManagedRuntime } from '../agents/runtime'
import type { ShowNotice } from '../notices'
import type { Reminders } from '../reminders'
import { reviewer } from '../reviewer'
import type { SessionsDeps } from '../sessions'
import { getRun } from '../store/runs'
import type { RunSupervisor } from '../supervisor'
import { runTrackerGuidance } from '../tickets/policy'
import { projectApproval } from '../tickets/projectApproval'
import { sessionCapabilities, type DiscoverySources } from './capabilities'
import { discoverConnectors } from './connectorDiscovery'
import { preferenceRequest, type PreferenceReview } from './preferences'
import type { SessionToolsServer } from './server'
import { orbitUpdateHandler, sessionToolHandlers, type OrbitUpdateTools, type ReadUsage } from './tools'
import type { TurnWaits } from './waits'

export interface SessionToolOptions extends DiscoverySources {
  ready: Promise<unknown>
  server: Pick<SessionToolsServer, 'bind'>
  waits: TurnWaits
  readUsage: ReadUsage
  showNotice?: ShowNotice
  reminders?: Reminders
  updates?: OrbitUpdateTools
  supervisor: Pick<RunSupervisor, 'agentLive' | 'connectorSnapshot'>
  saveAgent: ManagedRuntime['saveAgent']
  conversation: Pick<ManagedRuntime['conversation'], 'call'>
  preferences?: PreferenceReview
  projectApproved?(folder: string): void
  confirmProjectApproval(detail: string, signal?: AbortSignal): Promise<boolean>
}

/** Bind the socket once. A reattached session can call before launch has reconciled its run. */
export function bindSessionTools(sessions: SessionsDeps, options: SessionToolOptions): void {
  const { db } = sessions
  const { ready, supervisor, saveAgent, conversation, linear, updater, commands, sites } = options
  const tools = sessionToolHandlers(sessions, options.readUsage, options.waits, options.showNotice, options.reminders)
  const update = options.updates && orbitUpdateHandler(db, options.updates)
  const reminder = tools.reminder
  const request = options.preferences && preferenceRequest(db, id => supervisor.agentLive(id), options.preferences)
  const approveProject = projectApproval(db, (id) => supervisor.agentLive(id), options.confirmProjectApproval, options.projectApproved)
  options.server.bind({
    capabilities: (runId, args, exposed, signal) => ready.then(() => args.service !== undefined
      ? discoverConnectors(db, runId, args, (id, provider) => supervisor.connectorSnapshot(id, provider, signal), signal)
      : sessionCapabilities(db, runId, args, exposed, { linear, updater, commands, sites })),
    start: (...args) => ready.then(() => tools.start(...args)),
    send: (runId, args, signal) => ready.then(() => tools.send(runId, args, signal)),
    wait: (runId, args, signal) => ready.then(() => tools.wait(runId, args, signal)),
    read: (runId, args) => ready.then(() => tools.read(runId, args)),
    list: (runId) => ready.then(() => tools.list(runId)),
    cost: (runId) => ready.then(() => tools.cost(runId)),
    preferences: request && ((id, args, signal) => ready.then(() => request(id, args, signal))),
    projectApproval: (runId, args, signal) => ready.then(() => approveProject(runId, args, signal)),
    trackerPolicy: (runId) => runTrackerGuidance(db, runId),
    draft: (runId, args, kind) => ready.then(() => {
      if (!getRun(db, runId)) throw new Error('Unknown session.')
      const draft = kind === 'plan'
        ? saveAgent({ ...args, schemaVersion: 2 }, undefined, false, runId)
        : saveAgent(reviewer(args))
      const saved = 'Saved local draft “' + draft.definition.name + '” in Agents → ' + MANAGED_AGENTS_LABEL +
        '. No deployment or subscription was created.'
      return kind === 'plan'
        ? saved + ' Draft ID ' + draft.id + ', revision ' + draft.revision +
          '. Open Orbit Managed beside the composer to review its instructions and set up a run or schedule.'
        : saved
    }),
    managed: (runId, tool, args, signal) => ready.then(() => conversation.call(runId, tool, args, signal)),
    reminder: reminder && ((runId, args) => ready.then(() => reminder(runId, args))),
    notify: (runId, args) => ready.then(() => tools.notify(runId, args)),
    update: update && ((runId, tool, args, signal) => ready.then(() => update(runId, tool, args, signal))),
    live: (runId) => ready.then(() => supervisor.agentLive(runId)),
  })
}
