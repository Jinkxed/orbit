// Experimental Orbit plugin API 0.0.1 for views with the three Projects grants.
// Replies must be parsed before use. The host owns account identity and transport.
export type ProjectMethod = 'connect' | 'read' | 'snapshot' | 'save' | 'open'
  | 'external' | 'beginContext' | 'contextRead' | 'labels' | 'compose' | 'close'
export interface ProjectsApi {
  call(method: ProjectMethod, input?: unknown): Promise<unknown>
}
export type ViewEntry = { kind:'tab'|'action'; theme:Readonly<Record<string,string>> }
declare global {
  interface Window {
    readonly orbitPlugin: {
      views: { onOpen(receive: (entry:ViewEntry) => void): () => void }
      projects: ProjectsApi
    }
  }
}
