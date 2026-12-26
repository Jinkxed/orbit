import type { OrbitTarget } from './orbitLinks'

export type NonSessionKind = Exclude<OrbitTarget['kind'], 'session'>

export type LinkedWorkSource = 'manual' | 'agent'

export interface LinkedWork {
  url: string
  source: LinkedWorkSource
}

/** A fact supplied by the owning store. It has no editable link row. */
export interface WorkRelation {
  url: string
  label: string
}

export type WorkNeighbor = LinkedWork | WorkRelation
