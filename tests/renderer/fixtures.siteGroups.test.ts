import { describe, expect, it } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import type { ChangeEvent } from '../../src/shared/types'

const A = 'claude-artifacts:a1'
const B = 'chatgpt-sites:b2'
const C = 'collection:acme:c3'
const D = 'claude-artifacts:d4'

describe('the fixture bridge site groups', () => {
  it('keeps groups as main does: a group dissolves under two sites, and each change tells the windows once', async () => {
    const bridge = createFixtureBridge()
    expect(await bridge.sites.layout()).toEqual({ groups: [], groupOf: {} })
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))

    const g1 = await bridge.sites.group([A, B], '  Launch  ')
    expect(g1).toEqual({ id: expect.any(String), label: 'Launch' })
    const g2 = await bridge.sites.group([C, D], 'Docs')
    // A moves to Docs; Launch, left with B alone, dissolves.
    await bridge.sites.join(A, g2.id)
    expect(await bridge.sites.layout()).toEqual({ groups: [g2], groupOf: { [C]: g2.id, [D]: g2.id, [A]: g2.id } })
    await bridge.sites.leave(D)
    await bridge.sites.renameGroup(g2.id, 'Reference')
    expect(await bridge.sites.layout()).toEqual({ groups: [{ id: g2.id, label: 'Reference' }], groupOf: { [C]: g2.id, [A]: g2.id } })
    await bridge.sites.ungroup(g2.id)
    expect(await bridge.sites.layout()).toEqual({ groups: [], groupOf: {} })
    expect(seen).toEqual(Array(6).fill({ kind: 'siteGroups' }))

    await expect(bridge.sites.group([A], 'One')).rejects.toThrow('A group needs at least two distinct sites')
    await expect(bridge.sites.group([A, A], 'Twice')).rejects.toThrow('A group needs at least two distinct sites')
    // The same refusals, in the same order and words, as main's IPC checks and store.
    await expect(bridge.sites.group([A, A], '')).rejects.toThrow('Invalid group label')
    await expect(bridge.sites.group([A, 'bad\nkey'], 'Bad')).rejects.toThrow('Invalid site')
    await expect(bridge.sites.join(A, g1.id)).rejects.toThrow('That group is dissolved')
    await expect(bridge.sites.renameGroup(g2.id, 'Gone')).rejects.toThrow('That group is dissolved')
    await expect(bridge.sites.join(A, 'nope')).rejects.toThrow('Unknown group nope')
    await expect(bridge.sites.ungroup('nope')).rejects.toThrow('Unknown group nope')
    await expect(bridge.sites.leave('')).rejects.toThrow('Invalid site')
    expect(seen).toHaveLength(6)
    // Dissolving a dissolved group changes nothing and still tells the windows, as main does.
    await bridge.sites.ungroup(g1.id)
    expect(await bridge.sites.layout()).toEqual({ groups: [], groupOf: {} })
    expect(seen).toHaveLength(7)
  })

  it('starts from the seeded layout', async () => {
    const siteLayout = { groups: [{ id: 'sg1', label: 'Seeded' }], groupOf: { [A]: 'sg1', [B]: 'sg1' } }
    const bridge = createFixtureBridge({ siteLayout })
    expect(await bridge.sites.layout()).toEqual(siteLayout)
    await bridge.sites.leave(A)
    expect(await bridge.sites.layout()).toEqual({ groups: [], groupOf: {} })
  })
})
