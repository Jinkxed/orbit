import type { CalendarBridge } from './calendarAgent'
import type { AgentChoice } from './types'
import type { ManagedConfig, ManagedConversation, ManagedProject, ManagedState } from './managedRuns'
import type { AgentDefinition, AgentDraft, DraftList, Host, PortableDefinition, Revision, TestResult } from './portableAgents'

export interface ManagedBridge {
  conversation(runId: string, requestOnly?: boolean): Promise<ManagedConversation>
  answer(runId: string, requestId: string, accept: boolean): Promise<void>
  state(draft: Revision, conversationRunId?: string, watch?: string): Promise<ManagedState>
  stopState?(watch: string): Promise<void>
  chooseFolder(): Promise<string | null>
  reviewFolder(folder: string): Promise<{ project: ManagedProject; timeZone: string }>
  configure(draft: Revision, token: string | null, config: ManagedConfig, expectedProject: ManagedProject, schedule: { enable: boolean; timeZone: string }): Promise<void>
  setAutoDone?(draft: Revision, token: string, enabled: boolean): Promise<void>
  schedule(draft: Revision, token: string, enabled: boolean): Promise<void>
  investigate(draft: Revision, attemptId: string, choice: AgentChoice): Promise<string>
  runNow(draft: Revision, token: string): Promise<void>
  resetSession(draft: Revision, token: string): Promise<void>
}

export interface PortableBridge {
  managed?: ManagedBridge
  /** Omit ids to discover drafts. A run update reads only its known agents. */
  list(ids?: string[], mode?: 'status'): Promise<DraftList>
  save(definition: PortableDefinition, previous?: Revision, imported?: true): Promise<AgentDraft>
  history(id: string): Promise<AgentDraft[]>
  archive(previous: Revision): Promise<void>
  generate(request: string, model: string): Promise<AgentDefinition>
  preview(definition: AgentDefinition, model: string): Promise<TestResult[]>
  exportFile(definition: PortableDefinition): Promise<boolean>
  importFile(): Promise<PortableDefinition | null>
  openHost(host: Host): Promise<void>
}

export interface PortableAgentSurface {
  calendarAgent?: CalendarBridge
  portable?: PortableBridge
}
