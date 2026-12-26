import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveStatus, unshownStep } from '../../src/renderer/thread/LiveStatus'
import type { ThreadItem } from '../../src/shared/thread'
import type { ChangeEvent, OrbitBridge, Provider, SessionStep } from '../../src/shared/types'

const NOW = Date.parse('2026-12-09T12:00:00Z')
const STARTED = new Date(NOW - 72_000).toISOString()

/** The live status alone in a list, as the thread holds it; returns its row. */
function show(step: SessionStep, provider: Provider = 'claude'): HTMLElement {
  render(
    <ol>
      <LiveStatus provider={provider} step={step} />
    </ol>,
  )
  return screen.getByRole('listitem', { name: 'Working now' })
}

it.each(['codex', 'copilot'] as const)('updates the %s working line in place, defers hidden changes and never reads another run', async (provider) => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  let fire!: (e: ChangeEvent) => void
  const off = vi.fn()
  let message = 'Checking'
  const read = vi.fn(async () => message ? { name: 'demo.scan', summary: message } : null)
  const bridge = { sessions: { mcpProgress: read }, onChange: (fn: typeof fire) => { fire = fn; return off } } as unknown as OrbitBridge
  const change = (runId = 'a') => fire({ kind: 'mcpProgress', runId })
  try {
    const view = render(<LiveStatus step={{ text: 'Starting', tool: null }} provider={provider} bridge={bridge} runId="a" />)
    const row = screen.getByRole('listitem', { name: 'Working now' })
    change()
    change()
    expect(read).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    change('b')
    expect(read).toHaveBeenCalledExactlyOnceWith('a')
    expect(row).toHaveTextContent('demo.scan · Checking')
    message = '[Halfway](https://example.invalid)'
    await act(async () => change())
    expect(row).toHaveTextContent(message)
    expect(screen.queryByRole('link')).toBeNull()
    message = ''
    await act(async () => change())
    expect(row).toHaveTextContent('Starting')
    expect(screen.getAllByRole('listitem')).toEqual([row])
    view.unmount()
    expect(off).toHaveBeenCalledOnce()
  } finally {
    hidden.mockRestore()
  }
})

describe('LiveStatus', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: NOW }))
  afterEach(() => vi.useRealTimers())

  it('distinguishes the last reported tool time from the running turn clock', async () => {
    const bridge = {
      sessions: { mcpProgress: async () => ({ name: 'mcp__demo__scan', summary: '30s on tool' }) },
      onChange: () => () => {},
    } as unknown as OrbitBridge
    await act(async () => {
      render(<LiveStatus provider="claude" step={{ tool: null, text: null, startedAt: STARTED }} runId="r" bridge={bridge} />)
    })
    expect(screen.getByText('demo: scan · 30s on tool')).toBeInTheDocument()
    expect(screen.getByText('1m 12s total')).toBeInTheDocument()
  })

  it('leads with the thinking headline, the step under it, each named in full on hover', () => {
    const row = show({ tool: { name: 'Bash', summary: 'pnpm test' }, text: null, thought: 'Checking the layout constraints', startedAt: STARTED })
    expect(row).toHaveAttribute('aria-live', 'polite')
    const lines = row.querySelectorAll(':scope > span')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toHaveTextContent(/^Checking the layout constraints1m 12s$/)
    expect(screen.getByText('Checking the layout constraints')).toHaveAttribute('title', 'Checking the layout constraints')
    expect(lines[1]).toHaveTextContent(/^Bash pnpm test$/)
    expect(lines[1]).toHaveAttribute('title', 'Bash pnpm test')
  })

  it('without a headline the step leads alone, with no second line', () => {
    const row = show({ tool: { name: 'Read', summary: 'src/main/index.ts' }, text: null, startedAt: STARTED })
    const lines = row.querySelectorAll(':scope > span')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toHaveTextContent(/^Read src\/main\/index\.ts1m 12s$/)
    expect(screen.queryByText('Working')).toBeNull()
  })

  it("a step of text alone leads with the agent's line", () => {
    const row = show({ tool: null, text: 'The column folds now; checking the empty state next.' })
    expect(row).toHaveTextContent(/^The column folds now; checking the empty state next\.$/)
  })

  it('a turn that has not said anything yet reads Working with its clock', () => {
    const row = show({ tool: null, text: null, startedAt: STARTED })
    expect(row).toHaveTextContent(/^Working1m 12s$/)
  })

  // A headline arrives as thoughtHeadline made it, trimmed, so a blank one is empty.
  it('an empty headline counts as none', () => {
    const row = show({ tool: null, text: '   ', thought: '' })
    expect(row).toHaveTextContent(/^Working$/)
  })

  it('a headline with no step shows on one line', () => {
    const row = show({ tool: null, text: null, thought: 'Weighing two ways to fold the column' })
    expect(row.querySelectorAll(':scope > span')).toHaveLength(1)
    expect(row).toHaveTextContent(/^Weighing two ways to fold the column$/)
  })

  it('times the turn from its start every second, outside the live region', () => {
    show({ tool: { name: 'Bash', summary: 'pnpm test' }, text: null, thought: 'Reading the failures', startedAt: STARTED })
    const clock = screen.getByText('1m 12s')
    expect(clock).toHaveAttribute('aria-live', 'off')
    act(() => vi.advanceTimersByTime(1000))
    expect(clock).toHaveTextContent('1m 13s')
  })

  it('shows no clock without a start', () => {
    const row = show({ tool: { name: 'Bash', summary: 'pnpm test' }, text: null })
    expect(row).toHaveTextContent(/^Bash pnpm test$/)
  })
})

describe('unshownStep', () => {
  const said = (text: string): ThreadItem => ({ kind: 'assistant', id: 'a', text, at: null })
  const tools: ThreadItem = { kind: 'tools', id: 't', calls: [{ name: 'Bash', summary: 'ls' }] }

  it('leaves out a headline the thread already shows as the newest assistant item (a Gemini step thinking as its text)', () => {
    const step: SessionStep = { tool: { name: 'run_command', summary: 'ls' }, text: null, thought: 'Checking the folder layout' }
    const out = unshownStep(step, [said('**Checking the folder layout**\n\nI will list it.'), tools])
    expect(out.thought).toBeUndefined()
    expect(out.tool).toEqual(step.tool)
  })

  it("leaves out a headline the newest assistant item shows as any of its sections' headings", () => {
    const step: SessionStep = { tool: null, text: null, thought: 'Planning the fix' }
    expect(unshownStep(step, [said('**Checking the layout**\nIt clips.\n\n**Planning the fix**\nWiden it.')]).thought).toBeUndefined()
  })

  it("compares only with the running turn: an answer before Chad's newest message is no part of it", () => {
    const user: ThreadItem = { kind: 'user', id: 'u', text: 'Now the footer', at: null }
    const step: SessionStep = { tool: null, text: 'Checking the folder layout', thought: 'Checking the folder layout' }
    expect(unshownStep(step, [said('**Checking the folder layout**\n\nChecking the folder layout'), user, tools])).toEqual(step)
  })

  it('leaves out a text step cut short with an ellipsis when the item holds its start', () => {
    const step: SessionStep = { tool: null, text: 'Running the reconcile for Nov…' }
    expect(unshownStep(step, [said('Running the reconcile for November now.')]).text).toBeNull()
  })

  it('keeps a headline the thread does not show', () => {
    const step: SessionStep = { tool: null, text: null, thought: 'Weighing the two layouts' }
    expect(unshownStep(step, [said('Reading the composer first.')]).thought).toBe('Weighing the two layouts')
  })

  it('leaves out a text step the newest assistant item already says, keeping its start for the clock', () => {
    const step: SessionStep = { tool: null, text: 'Running the reconcile for November now.', startedAt: STARTED }
    expect(unshownStep(step, [said('Billing counts seats at invoice time.\n\nRunning the reconcile for November now.')])).toEqual({
      tool: null,
      text: null,
      startedAt: STARTED,
    })
  })

  it('keeps a tool step whatever the thread says, and the step as it is with no assistant item', () => {
    const step: SessionStep = { tool: { name: 'Read', summary: 'a.md' }, text: null, thought: 'Reading notes' }
    expect(unshownStep(step, [said('Reading notes')]).tool).toEqual(step.tool)
    expect(unshownStep(step, [tools])).toBe(step)
  })
})
