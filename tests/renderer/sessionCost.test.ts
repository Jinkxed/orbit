import { describe, expect, it } from 'vitest'
import { addCosts, costLines, formatUsd, type SessionCost } from '../../src/shared/cost'

/** A session's cost, read through and with every model priced unless `over` says otherwise. */
const cost = (usd: number, over: Partial<SessionCost> = {}): SessionCost => ({ usd, unpriced: [], partial: false, ...over })

describe('costLines: what a card host tooltip says the work would cost', () => {
  it('says nothing when no session of the card has a record to read, so the tooltip stays "Hosted by" alone', () => {
    expect(costLines(undefined, [])).toEqual([])
    expect(costLines(undefined, [undefined, undefined])).toEqual([])
  })

  it('gives the total at API prices, in dollars and cents', () => {
    expect(costLines(cost(4.12), [])).toEqual(['$4.12 at API prices'])
    expect(costLines(cost(4.125), [])).toEqual(['$4.13 at API prices'])
    expect(costLines(cost(1204.5), [])).toEqual(['$1,204.50 at API prices'])
  })

  it('shows a positive amount under a cent as "<$0.01", and nothing for a card priced at nothing, read through or not', () => {
    expect(costLines(cost(0.003), [])).toEqual(['<$0.01 at API prices'])
    expect(costLines(cost(0), [])).toEqual([])
    expect(costLines(cost(0), [cost(0)])).toEqual([])
    // Not read yet, or read so far to nothing: nothing to say yet either.
    expect(costLines(cost(0, { partial: true }), [])).toEqual([])
    expect(costLines(cost(0, { partial: true }), [cost(0, { partial: true })])).toEqual([])
  })

  it('says the side sessions are in the total only when one added dollars or an unpriced model', () => {
    expect(costLines(cost(5.2), [cost(1.6)])).toEqual(['$6.80 at API prices, side sessions included'])
    expect(costLines(cost(5.2), [cost(0)])).toEqual(['$5.20 at API prices'])
  })

  it('says "so far" while the card or a side session is not read through, or not read yet', () => {
    expect(costLines(cost(4.12, { partial: true }), [])).toEqual(['$4.12 at API prices so far'])
    expect(costLines(cost(5.2), [cost(1.6, { partial: true })])).toEqual(['$6.80 at API prices so far, side sessions included'])
    // A side session not read yet: nothing so far, partial.
    expect(costLines(cost(5.2), [cost(0, { partial: true })])).toEqual(['$5.20 at API prices so far'])
    expect(costLines(cost(5.2), [cost(0, { partial: true }), cost(1.6)])).toEqual(['$6.80 at API prices so far, side sessions included'])
  })

  it('gives a final total when a session of the card has no record to read (no cost): nothing waits on it', () => {
    expect(costLines(cost(5.2), [undefined])).toEqual(['$5.20 at API prices'])
    expect(costLines(cost(5.2), [undefined, cost(1.6)])).toEqual(['$6.80 at API prices, side sessions included'])
    expect(costLines(undefined, [cost(1.6)])).toEqual(['$1.60 at API prices, side sessions included'])
  })

  it('names the models left out of a total for want of a price, those only a side session used included', () => {
    expect(costLines(cost(2.37, { unpriced: ['claude-sonnet-5-preview', 'gpt-5.5-codex-mini'] }), [cost(0)])).toEqual([
      '$2.37 at API prices',
      'Not counted, no price yet: claude-sonnet-5-preview, gpt-5.5-codex-mini',
    ])
    expect(costLines(cost(2.37), [cost(0.5, { unpriced: ['side-only-model'] })])).toEqual([
      '$2.87 at API prices, side sessions included',
      'Not counted, no price yet: side-only-model',
    ])
    // A side session that used only an unpriced model is in the total too.
    expect(costLines(cost(2.37), [cost(0, { unpriced: ['side-only-model'] })])).toEqual([
      '$2.37 at API prices, side sessions included',
      'Not counted, no price yet: side-only-model',
    ])
  })

  it('when nothing was priced, says the cost is not known for those models instead of "$0.00"', () => {
    expect(costLines(cost(0, { unpriced: ['gpt-5.5-codex-mini'] }), [])).toEqual(['Cost not known for gpt-5.5-codex-mini'])
    expect(costLines(cost(0, { unpriced: ['a-model'] }), [cost(0, { unpriced: ['b-model'] })])).toEqual(['Cost not known for a-model, b-model'])
  })

  it('ends with "Billed by OpenRouter" when a host bills some of the work, after the price and the unpriced models', () => {
    const openRouter = { billedBy: ['OpenRouter'] }
    expect(costLines(cost(0, openRouter), [])).toEqual(['Billed by OpenRouter'])
    // A mixed session: priced work and routed work.
    expect(costLines(cost(4.12, openRouter), [])).toEqual(['$4.12 at API prices', 'Billed by OpenRouter'])
    expect(costLines(cost(4.12, { ...openRouter, partial: true, unpriced: ['side-only-model'] }), [])).toEqual([
      '$4.12 at API prices so far',
      'Not counted, no price yet: side-only-model',
      'Billed by OpenRouter',
    ])
    expect(costLines(cost(0, { ...openRouter, unpriced: ['gpt-5.5-codex-mini'] }), [])).toEqual(['Cost not known for gpt-5.5-codex-mini', 'Billed by OpenRouter'])
    // A routed side session adds its host, not dollars, so the total is not "side sessions included".
    expect(costLines(cost(3), [cost(0, openRouter)])).toEqual(['$3.00 at API prices', 'Billed by OpenRouter'])
    expect(costLines(cost(3), [cost(1, openRouter), undefined])).toEqual(['$4.00 at API prices, side sessions included', 'Billed by OpenRouter'])
  })
})

describe('addCosts: a card and its side sessions together', () => {
  it('is undefined when no session has a cost', () => {
    expect(addCosts([])).toBeUndefined()
    expect(addCosts([undefined, undefined])).toBeUndefined()
  })

  it('sums the dollars of the sessions that have one, and unions their unpriced models, sorted and once each', () => {
    expect(addCosts([cost(1.25, { unpriced: ['z-model', 'a-model'] }), undefined, cost(2, { unpriced: ['a-model', 'm-model'] })])).toEqual(
      cost(3.25, { unpriced: ['a-model', 'm-model', 'z-model'] }),
    )
    // Only a side session used an unpriced model: it is still named.
    expect(addCosts([cost(1), cost(0.5, { unpriced: ['side-only-model'] })])).toEqual(cost(1.5, { unpriced: ['side-only-model'] }))
  })

  it('unions the hosts that bill their own work, sorted and once each, and leaves billedBy off when none did', () => {
    expect(addCosts([cost(1, { billedBy: ['OpenRouter'] }), cost(2), cost(0, { billedBy: ['OpenRouter'] })])).toEqual(cost(3, { billedBy: ['OpenRouter'] }))
    expect(addCosts([cost(1), cost(2)])).not.toHaveProperty('billedBy')
  })

  it('is partial when any session it adds is', () => {
    expect(addCosts([cost(1), cost(2)])?.partial).toBe(false)
    expect(addCosts([cost(1), cost(2, { partial: true })])?.partial).toBe(true)
    expect(addCosts([cost(1, { partial: true }), undefined])?.partial).toBe(true)
  })
})

describe('formatUsd', () => {
  it('shows every positive amount under a cent as "<$0.01", a cent and up in dollars and cents', () => {
    expect(formatUsd(0.000_001)).toBe('<$0.01')
    expect(formatUsd(0.004)).toBe('<$0.01')
    expect(formatUsd(0.005)).toBe('<$0.01')
    expect(formatUsd(0.007)).toBe('<$0.01')
    expect(formatUsd(0.009_99)).toBe('<$0.01')
    expect(formatUsd(0.01)).toBe('$0.01')
    expect(formatUsd(0.014)).toBe('$0.01')
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(1204.5)).toBe('$1,204.50')
  })
})
