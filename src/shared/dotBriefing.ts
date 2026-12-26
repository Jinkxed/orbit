export const BRIEF_LIMIT = 6

export interface BriefChoice {
  key: string
  title: string
  detail: string
  kind: 'session' | 'task'
}

export interface BriefDelivery {
  runId: string
  /** Inspect the recorded attempt in the thread before considering a retry. */
  unconfirmed: boolean
}

export interface DotBriefingApi {
  choices(): Promise<BriefChoice[]>
  preview(keys: string[], roomId: string): Promise<{ text: string; token: string }>
  /** Only the reviewed message may be sent. Returns the connected dot's run. */
  send(token: string): Promise<BriefDelivery>
}
