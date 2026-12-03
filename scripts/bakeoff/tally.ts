import type { BakeoffRow, Side } from './run.ts'

export interface PicksPayload {
  run: string
  overall: string | null
  picks: Record<string, Side | 'tie'>
}

export interface Tally {
  claude: number
  codex: number
  tie: number
  unpicked: number
  overall: string | null
}

/** Resolves each pasted A/B/tie pick through the row's mapping into wins per backend. */
export function tally(rows: Pick<BakeoffRow, 'id' | 'mapping'>[], payload: PicksPayload): Tally {
  const out: Tally = { claude: 0, codex: 0, tie: 0, unpicked: 0, overall: payload.overall }
  for (const r of rows) {
    const pick = payload.picks[r.id]
    if (!pick) out.unpicked++
    else if (pick === 'tie') out.tie++
    else out[r.mapping[pick]]++
  }
  return out
}
