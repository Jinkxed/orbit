/**
 * One thing Cowork has (a plugin, by its `name@marketplace` as both installed_plugins.json files key it; a scheduled
 * task, by its id), and whether Claude Code has it too (for a task: the desktop app's Claude Code scheduler).
 */
export interface CoworkItem {
  id: string
  inClaudeCode: boolean
}

/** What Cowork set up on this Mac that Claude Code can take over: found is false when there is no Cowork data at all. */
export interface CoworkSetup {
  found: boolean
  plugins: CoworkItem[]
  tasks: CoworkItem[]
  /** Why a part could not be read (a file that is not JSON, or not its shape); what it holds is left out of the lists. */
  errors: string[]
}

/** How bringing one plugin or task over ended: done now, already there (nothing done), or failed with why. */
export interface CoworkStepResult {
  /** The plugin's `name@marketplace` or the task's id. */
  id: string
  outcome: 'done' | 'already' | 'failed'
  message: string
}

export type CoworkResults = CoworkStepResult[]
