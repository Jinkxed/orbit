import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { CostChip } from '../../src/renderer/usage/CostChip'
import { everyAgent } from '../../src/shared/agents'
import type { SessionCost } from '../../src/shared/cost'
import { tooltipOf } from './tooltip'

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

  it('shows credits in the chip, with separate token, cache and request counts in the tooltip', () => {
    render(<CostChip own={cost(0, { copilot: {
      inputTokens: 1_207, outputTokens: 12, cacheReadTokens: 40, cacheWriteTokens: 0, credits: 0.0025, premiumRequests: 2,
    }, partial: true })} />)
    expect(chip()).toHaveTextContent(/^0\.0025 credits$/)
    expect(chip()).toHaveAccessibleName('Session cost: Copilot tokens so far: 1,207 input, 12 output, 40 cache read, 0 cache write. Copilot usage so far: 0.0025 credits, 2 premium requests')
    expect(tooltipOf(chip())).toBe('Copilot tokens so far: 1,207 input, 12 output, 40 cache read, 0 cache writeCopilot usage so far: 0.0025 credits, 2 premium requests')
  })

  it('shows available token counts or premium requests when credits were unreported', () => {
    const { rerender } = render(<CostChip own={cost(0, { copilot: { inputTokens: 200, outputTokens: 8, cacheReadTokens: 45 } })} />)
    expect(chip()).toHaveTextContent(/^200 in · 8 out$/)
    expect(tooltipOf(chip())).toBe('Copilot tokens: 200 input, 8 output, 45 cache read')
    rerender(<CostChip own={cost(0, { copilot: { cacheWriteTokens: 0 } })} />)
    expect(chip()).toHaveTextContent(/^0 cache write$/)
    rerender(<CostChip own={cost(0, { copilot: { premiumRequests: 1 } })} />)
    expect(chip()).toHaveTextContent(/^1 premium request$/)
  })

  it('shows both dollars and reported Copilot usage for a mixed family', () => {
    render(<CostChip own={cost(1.5)} sides={[cost(0, { copilot: { credits: 0 } })]} />)
    expect(chip()).toHaveTextContent(/^\$1\.50 · 0 credits$/)
    expect(chip()).toHaveAccessibleName('Session cost: $1.50 at API prices. Copilot usage, side sessions included: 0 credits')
  })

  it('shows nothing with no cost read, nothing spent so far, or nothing spent', () => {
    const { rerender } = render(<CostChip own={undefined} sides={[]} />)
    noChip()
    rerender(<CostChip own={cost(0, { partial: true })} sides={[cost(0, { partial: true })]} />)
    noChip()
    rerender(<CostChip own={cost(0)} sides={[undefined]} />)
    noChip()
    rerender(<CostChip own={cost(0, { copilot: {}, partial: true })} />)
    noChip()
  })

  function renderComposers(ui: ReactNode) {
    const bridge = createFixtureBridge({ agents: everyAgent('installed') })
    render(<AgentsProvider bridge={bridge}>{ui}</AgentsProvider>)
  }

  it("sits with Send in a reply's row, and never in a new session's", () => {
    const settings = createFixtureBridge().settings
    renderComposers(
      <>
        <SessionComposer mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/w'], chooseFolder: async () => null, settings }} />
        <SessionComposer mode={{ kind: 'reply', model: null, provider: 'claude', folder: '/w', onReply: async () => {}, cost: { own: cost(4.12), sides: [] } }} />
      </>,
    )
    const sends = screen.getAllByRole('button', { name: 'Send' })
    expect(chip().parentElement).toContainElement(sends[1]!)
    expect(chip().parentElement).not.toContainElement(sends[0]!)
  })

  it('shows nothing in a reply with no cost', () => {
    renderComposers(<SessionComposer mode={{ kind: 'reply', model: null, provider: 'claude', folder: '/w', onReply: async () => {}, cost: { own: undefined, sides: [] } }} />)
    noChip()
  })
})
