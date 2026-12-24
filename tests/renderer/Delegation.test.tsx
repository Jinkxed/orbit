import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { DelegationPanel } from '../../src/renderer/settings/DelegationSettings'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { everyAgent } from '../../src/shared/agents'
import { DELEGATION_KEY, delegationRunKey, parseDelegation } from '../../src/shared/delegation'
import { renderWithAgents } from './renderWithAgents'

const button = (name: string) => screen.findByRole('button', { name })
const checked = (name: string) => screen.getByRole('checkbox', { name })
const pick = (name: string) => fireEvent.click(screen.getByRole('menuitemradio', { name }))

describe('Automatic model delegation', () => {
  it('opens Settings from the composer, edits independent roles and applies the default to the unsent draft', async () => {
    const bridge = createFixtureBridge({ settings: { 'agent.preferred': 'claude' } })
    render(<App bridge={bridge} />)
    fireEvent.click(await button('Delegation: Off'))
    expect(screen.getByText(/share prompts and project data/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Configure models…' }))
    const strategies = within(await screen.findByRole('radiogroup', { name: 'Default delegation' }))
    const off = strategies.getByRole('radio', { name: 'Off' })
    const balanced = strategies.getByRole('radio', { name: 'Balanced' })
    expect(off).toBeChecked()
    expect(within(strategies.getByRole('radio', { name: 'Conservative' })).getByText(/verify the figures/)).toBeVisible()
    expect(within(off).getByText(/Your model researches/)).toBeVisible()
    expect(within(balanced).getByText(/writes the report while a worker compares sources/)).toBeVisible()
    expect(within(strategies.getByRole('radio', { name: 'Economy' })).getByText(/drafts and revises/)).toBeVisible()
    expect(screen.getByText(/Even Economy can cost more/)).toBeVisible()
    fireEvent.click(balanced)
    expect(balanced).toBeChecked()
    expect(balanced).toHaveAccessibleDescription(/does the main work and can share independent tasks in parallel/)
    expect(screen.getByText(/Executors do the work and handle repairs/)).toBeVisible()
    // Read the role grid once instead of computing every checkbox's name for each assertion.
    const boxes = screen.getAllByRole('checkbox')
    const role = (name: string) => {
      const matches = boxes.filter(box => box.getAttribute('aria-label') === name)
      expect(matches).toHaveLength(1)
      expect(matches[0]).toHaveAccessibleName(name)
      return matches[0]!
    }
    expect(role('Opus 5.5 · Lead')).toBeChecked()
    expect(role('GPT-6.2 Astra · Review')).toBeChecked()
    expect(role('GPT-6.2 Sol · Execute')).toBeChecked()
    expect(role('Haiku 5.5 · Execute')).not.toBeChecked()
    expect(role('GPT-6.1 Terra · Execute')).not.toBeChecked()
    expect(role('Fable 5.2 · Lead')).not.toBeChecked()
    fireEvent.click(role('Haiku 5.5 · Execute'))
    fireEvent.click(role('GPT-6.2 Sol · Execute'))
    fireEvent.click(await button('Cross-provider delegation: On'))
    fireEvent.click(screen.getByRole('option', { name: 'Off' }))
    // The worker limits start at their defaults and save as picked.
    expect(await button('Workers per request: 10')).toBeVisible()
    expect(await button('Follow-ups per worker: 3')).toBeVisible()
    fireEvent.click(await button('Workers at once: 5'))
    fireEvent.click(screen.getByRole('option', { name: '2' }))
    const saved = parseDelegation(await bridge.settings.get(DELEGATION_KEY))
    expect(saved).toMatchObject({ strategy: 'balanced', crossProvider: false, limits: { total: 10, concurrent: 2, followUps: 3 } })
    expect(saved.roles['claude-haiku-5-5']).toEqual(['execute'])
    expect(saved.roles['gpt-6.2-sol']).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(await button('Delegation: Balanced'))
    expect(screen.getByText('Tasks stay with the selected provider.')).toBeVisible()
  })

  it('queues the explicit composer override with a Night shift task', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude' } })
    const add = vi.spyOn(bridge.shifts, 'add')
    render(<App bridge={bridge} />)
    fireEvent.click(await button('Delegation: Off'))
    pick('Balanced')
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Check the UI' } })
    fireEvent.click(await button('Add to a shift'))
    await waitFor(() => expect(add).toHaveBeenCalledWith(expect.objectContaining({ delegation: 'balanced', groupId: 'night' })))
  })

  it('uses a session override on the first send, then lets the thread change and reset it without changing the default', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude' } })
    const start = vi.spyOn(bridge.sessions, 'start')
    render(<App bridge={bridge} />)
    const off = await button('Delegation: Off')
    expect(off).toHaveTextContent(/^$/)
    fireEvent.click(off)
    const icon = (name: string) => screen.getByRole('menuitemradio', { name }).querySelector('svg')?.outerHTML
    const icons = ['Off', 'Conservative', 'Balanced', 'Economy'].map(icon)
    expect(icons).not.toContain(undefined)
    expect(new Set(icons).size).toBe(icons.length)
    const economy = icon('Economy')
    expect(within(screen.getByRole('menuitemradio', { name: 'Economy' })).getByText(/including fixes, to one lower-cost worker/)).toBeVisible()
    pick('Economy')
    expect((await button('Delegation: Economy')).querySelector('svg')?.outerHTML).toBe(economy)
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Check the UI' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ delegation: 'economy' })))
    const run = await start.mock.results[0]!.value
    const stored = () => bridge.settings.get(delegationRunKey(run.id))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull())
    fireEvent.click(await button('Delegation: Economy'))
    pick('Conservative')
    expect(await stored()).toBe('conservative')
    fireEvent.click(await button('Delegation: Conservative'))
    pick('Default (Off)')
    expect(await stored()).toBe('')
    expect(await bridge.settings.get(DELEGATION_KEY)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    expect(await button('Delegation: Off')).toBeVisible()
  })

  it('keeps workers with no Lead role out of automatic delegation even when the default is on', async () => {
    const settings = { 'agent.preferred': 'codex', [DELEGATION_KEY]: JSON.stringify({ ...parseDelegation(null), strategy: 'balanced' }) }
    render(<App bridge={createFixtureBridge({ settings })} />)
    fireEvent.click(await button('Delegation: Unavailable'))
    expect(screen.getByText('GPT-6.2 Sol isn’t enabled as a lead.')).toBeVisible()
    expect(screen.getByRole('menuitemradio', { name: 'Economy' })).toHaveAttribute('aria-disabled', 'true')
    pick('Economy')
    expect(screen.getByRole('menu', { name: 'Delegation' })).toBeVisible()
    pick('Off')
    expect(await button('Delegation: Off')).toBeVisible()
  })

  it('restores the saved roles if a write fails', async () => {
    renderWithAgents(everyAgent('installed'), (settings) => {
      settings.set = async () => { throw new Error('disk full') }
      return <DelegationPanel settings={settings} />
    })
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Opus 5.5 · Review' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(checked('Opus 5.5 · Review')).toBeChecked()
  })
})
