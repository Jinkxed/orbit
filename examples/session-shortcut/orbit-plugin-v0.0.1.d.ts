// Experimental Orbit plugin API 0.0.1 for basic views.
type OrbitPluginTheme = Readonly<Record<string, string>>

type OrbitPluginViewEntry =
  | { kind: 'tab'; theme: OrbitPluginTheme }
  | { kind: 'action'; theme: OrbitPluginTheme; token: string }

interface OrbitPluginApi {
  views: { onOpen(receive: (entry: OrbitPluginViewEntry) => void): () => void }
}

interface Window {
  readonly orbitPlugin: OrbitPluginApi
}
