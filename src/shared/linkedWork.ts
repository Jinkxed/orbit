import type { OrbitTarget } from './orbitLinks'

export type NonSessionKind = Exclude<OrbitTarget['kind'], 'session'>

export type LinkedWorkSource = 'manual' | 'agent'

export interface LinkedWork {
  url: string
  source: LinkedWorkSource
}
