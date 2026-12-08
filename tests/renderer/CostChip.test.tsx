import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { CostChip } from '../../src/renderer/usage/CostChip'
import { WeekHoursProvider } from '../../src/renderer/usage/useWeekHours'
import { everyAgent } from '../../src/shared/agents'
import type { SessionCost } from '../../src/shared/cost'
import { pollUntil, tooltipOf } from './tooltip'

/** A session's cost, read through and with every model priced unless `over` says otherwise. */
const cost = (usd: number, over: Partial<SessionCost> = {}): SessionCost => ({ usd, unpriced: [], partial: false, ...over })
const chip = () => screen.getByRole('group', { name: /^Session cost/ })
const noChip = () => expect(screen.queryByRole('group', { name: /^Session cost/ })).toBeNull()

describe('CostChip', () => {
  it("shows the session's dollars, and its card's cost lines on hover", () => {
    render(<CostChip own={cost(4.12)} sides={[]} />)
    expect(chip()).toHaveTextContent(/^\$4\.12$/)
    expect(chip()).toHaveAccessibleName('Session cost: $4.12 at API prices')
    expect(tooltipOf(chip())).toBe('$4.12 at API prices')
  })

  it("adds its side sessions' dollars, says so, and names the models left out", () => {
    render(<CostChip own={cost(5.2, { partial: true })} sides={[cost(1.6, { unpriced: ['side-only-model'] }), undefined]} />)
    // "so far" stays in the tooltip, off the chip.
    expect(chip()).toHaveTextContent(/^\$6\.80$/)
    expect(tooltipOf(chip())).toBe('$6.80 at API prices so far, side sessions includedNot counted, no price yet: side-only-model')
    expect(chip()).toHaveAccessibleName('Session cost: $6.80 at API prices so far, side sessions included. Not counted, no price yet: side-only-model')
  })

  it('says n/a when only unpriced models were used', () => {
    render(<CostChip own={cost(0, { unpriced: ['gpt-5.5-codex-mini'] })} sides={[]} />)
    expect(chip()).toHaveTextContent(/^Cost n\/a$/)
    expect(tooltipOf(chip())).toBe('Cost not known for gpt-5.5-codex-mini')
  })

  it('shows nothing with no cost read, nothing spent so far, or nothing spent', () => {
    const { rerender } = render(<CostChip own={undefined} sides={[]} />)
    noChip()
    rerender(<CostChip own={cost(0, { partial: true })} sides={[cost(0, { partial: true })]} />)
    noChip()
    rerender(<CostChip own={cost(0)} sides={[undefined]} />)
    noChip()
  })

  /** Both composers beside a week's hours, so the ratio chip shows too. */
  function renderComposers(ui: ReactNode) {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), hours: { weekStart: Date.now() - 3_600_000, agentMs: 1, humanMs: 1, ratio: 1, previousRatio: null } })
    render(
      <AgentsProvider bridge={bridge}>
        <WeekHoursProvider bridge={bridge}>{ui}</WeekHoursProvider>
      </AgentsProvider>,
    )
    return bridge
  }

  it("sits just before the week's ratio in a reply's row, and never in a new session's", async () => {
    const settings = createFixtureBridge().settings
    renderComposers(
      <>
        <SessionComposer mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/w'], chooseFolder: async () => null, settings }} />
        <SessionComposer mode={{ kind: 'reply', model: null, provider: 'claude', folder: '/w', onReply: async () => {}, cost: { own: cost(4.12), sides: [] } }} />
      </>,
    )
    await pollUntil(() => expect(screen.getAllByRole('group', { name: /hours/ })).toHaveLength(2))
    const [, replyRatio] = screen.getAllByRole('group', { name: /hours/ })
    expect(screen.getAllByRole('group', { name: /^Session cost/ })).toHaveLength(1)
    expect(chip().nextElementSibling).toBe(replyRatio)
  })

  it('shows nothing in a reply with no cost', async () => {
    renderComposers(<SessionComposer mode={{ kind: 'reply', model: null, provider: 'claude', folder: '/w', onReply: async () => {}, cost: { own: undefined, sides: [] } }} />)
    await pollUntil(() => expect(screen.getByRole('group', { name: /hours/ })).toBeInTheDocument())
    noChip()
  })
})
