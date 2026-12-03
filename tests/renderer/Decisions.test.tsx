import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { Board } from '../../src/renderer/board/Board'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { Decisions } from '../../src/renderer/goal/Decisions'
import { RunLog } from '../../src/renderer/goal/RunLog'
import type { Decision } from '../../src/shared/types'
import { goal, run, imageUrl } from './helpers'

const decision = (partial: Partial<Decision> & Pick<Decision, 'id' | 'text'>): Decision => ({
  goalId: 'g1',
  state: 'candidate',
  madeBy: 'generated',
  sourceRunId: 'r1',
  evidence: [],
  source: null,
  createdAt: '2026-11-25T10:00:00.000Z',
  updatedAt: '2026-11-25T10:00:00.000Z',
  ...partial,
})

const candidate = decision({
  id: 'd1',
  text: 'push back on the liability cap first',
  evidence: [{ label: 'Legal thread', url: 'https://example.com/thread' }],
})
const mine = decision({ id: 'd0', text: 'Keep the 60 day renewal notice', state: 'confirmed', madeBy: 'chad', sourceRunId: null })

/** The goal view of a fixture bridge holding one goal, one run and the given decisions. */
function setup(decisions: Decision[]) {
  const bridge = createFixtureBridge({
    goals: [goal({ id: 'g1', title: 'Vendor contract' })],
    runs: [run({ id: 'r1', goalId: 'g1', provider: 'claude' })],
    decisions,
    settings: { 'ui.selected': 'g1' },
  })
  render(<App bridge={bridge} />)
  return bridge
}

const yours = () => screen.getByRole('list', { name: 'Your decisions' })
const candidates = () => screen.getByRole('list', { name: 'Generated decisions' })

describe('Decisions', () => {
  it('candidate renders with Generated tag and three actions', () => {
    render(<Decisions decisions={[mine, candidate]} onRecord={vi.fn()} onConfirm={vi.fn()} onDismiss={vi.fn()} onOpenExternal={vi.fn()} />)
    const item = within(candidates()).getByRole('listitem')
    // Verbatim: generated text keeps its own casing.
    expect(within(item).getByText('push back on the liability cap first')).toBeInTheDocument()
    // One Generated tag for the text, one for its model-written evidence.
    expect(within(item).getAllByText('Generated')).toHaveLength(2)
    expect(within(item).queryByText('Your decision')).not.toBeInTheDocument()
    for (const name of ['Confirm', 'Edit', 'Dismiss']) expect(within(item).getByRole('button', { name })).toBeInTheDocument()
    // Chad's own decision comes first and is labeled his, with no candidate actions.
    const own = within(yours()).getByRole('listitem')
    expect(within(own).getByText('Your decision')).toBeInTheDocument()
    expect(within(own).queryByText('Generated')).not.toBeInTheDocument()
    expect(within(own).queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
    expect(
      yours().compareDocumentPosition(candidates()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('an evidence link opens through openExternal, never in the app', () => {
    const onOpenExternal = vi.fn()
    render(<Decisions decisions={[candidate]} onRecord={vi.fn()} onConfirm={vi.fn()} onDismiss={vi.fn()} onOpenExternal={onOpenExternal} />)
    const link = screen.getByRole('link', { name: 'Legal thread' })
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    fireEvent(link, click)
    expect(click.defaultPrevented).toBe(true)
    expect(onOpenExternal).toHaveBeenCalledWith('https://example.com/thread')
  })

  it('only http(s) evidence becomes a link; other sources show as plain labels', () => {
    const mixed = decision({
      id: 'd2',
      text: 'x',
      evidence: [
        { label: 'Local file', url: 'file:///etc/passwd' },
        { label: 'Script', url: 'javascript:alert(1)' },
        { label: 'Web', url: 'http://example.com/a' },
      ],
    })
    const onOpenExternal = vi.fn()
    render(<Decisions decisions={[mixed]} onRecord={vi.fn()} onConfirm={vi.fn()} onDismiss={vi.fn()} onOpenExternal={onOpenExternal} />)
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['Web'])
    fireEvent.click(screen.getByText('Local file'))
    expect(onOpenExternal).not.toHaveBeenCalled()
  })

  it('"Your decision" is an outline tag with no fill; "Generated" keeps its color', () => {
    render(<Decisions decisions={[mine, candidate]} onRecord={vi.fn()} onConfirm={vi.fn()} onDismiss={vi.fn()} onOpenExternal={vi.fn()} />)
    expect(screen.getByText('Your decision').closest('[data-color]')).toHaveAttribute('data-color', 'outline')
    for (const tag of screen.getAllByText('Generated')) expect(tag.closest('[data-color]')).toHaveAttribute('data-color', 'lilac')
  })

  it('a lookup-found candidate says so next to its Generated tag', () => {
    render(
      <Decisions
        decisions={[decision({ id: 'd5', text: 'cap at 12 months', source: 'lookup' })]}
        onRecord={vi.fn()}
        onConfirm={vi.fn()}
        onDismiss={vi.fn()}
        onOpenExternal={vi.fn()}
      />,
    )
    const item = screen.getByText('cap at 12 months').closest('li')!
    expect(within(item).getAllByText('Generated').length).toBeGreaterThanOrEqual(1)
    expect(within(item).getByText('Found by connector lookup')).toBeInTheDocument()
  })

  it('evidence labels carry a Generated marker, even under a confirmed decision', () => {
    const confirmed = decision({
      id: 'd6',
      text: 'Keep the cap',
      state: 'confirmed',
      madeBy: 'chad',
      evidence: [{ label: 'Linear INT-12', url: 'https://linear.app/x' }],
    })
    render(<Decisions decisions={[confirmed]} onRecord={vi.fn()} onConfirm={vi.fn()} onDismiss={vi.fn()} onOpenExternal={vi.fn()} />)
    const item = screen.getByText('Keep the cap').closest('li')!
    expect(within(item).getByText('Your decision')).toBeInTheDocument()
    const evidence = within(item).getByText(/Checked against/)
    expect(within(evidence).getByText('Generated')).toBeInTheDocument()
  })

  it('a confirmed decision keeps its evidence links', () => {
    const confirmed = { ...candidate, state: 'confirmed' as const, madeBy: 'chad' as const }
    render(<Decisions decisions={[confirmed]} onRecord={vi.fn()} onConfirm={vi.fn()} onDismiss={vi.fn()} onOpenExternal={vi.fn()} />)
    expect(within(yours()).getByRole('link', { name: 'Legal thread' })).toHaveAttribute('href', 'https://example.com/thread')
  })

  it('confirm moves it to Your decisions', async () => {
    const bridge = setup([candidate])
    fireEvent.click(within(await screen.findByRole('list', { name: 'Generated decisions' })).getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(within(yours()).getByText('push back on the liability cap first')).toBeInTheDocument())
    expect(within(yours()).getByText('Your decision')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Generated decisions' })).not.toBeInTheDocument()
    expect(await bridge.decisions.list('g1')).toMatchObject([{ id: 'd1', state: 'confirmed', madeBy: 'chad' }])
  })

  it("edit then confirm stores Chad's text", async () => {
    const bridge = setup([candidate])
    const list = await screen.findByRole('list', { name: 'Generated decisions' })
    fireEvent.click(within(list).getByRole('button', { name: 'Edit' }))
    const input = within(list).getByRole('textbox', { name: 'Decision text' })
    expect(input).toHaveValue('push back on the liability cap first')
    fireEvent.change(input, { target: { value: 'Lead with the liability cap, then indemnity' } })
    fireEvent.click(within(list).getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(within(yours()).getByText('Lead with the liability cap, then indemnity')).toBeInTheDocument())
    expect(await bridge.decisions.list('g1')).toMatchObject([
      { id: 'd1', text: 'Lead with the liability cap, then indemnity', state: 'confirmed', madeBy: 'chad' },
    ])
  })

  it('dismiss hides the candidate', async () => {
    const bridge = setup([candidate])
    fireEvent.click(within(await screen.findByRole('list', { name: 'Generated decisions' })).getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByText('push back on the liability cap first')).not.toBeInTheDocument())
    expect(await bridge.decisions.list('g1')).toEqual([])
  })

  it('record a decision adds a confirmed one', async () => {
    const bridge = setup([])
    const field = await screen.findByRole('textbox', { name: 'Record a decision' })
    expect(screen.getByRole('button', { name: 'Record' })).toBeDisabled()
    fireEvent.change(field, { target: { value: 'Ship the redline summary to legal on Friday' } })
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    await waitFor(() => expect(within(yours()).getByText('Ship the redline summary to legal on Friday')).toBeInTheDocument())
    expect(within(yours()).getByText('Your decision')).toBeInTheDocument()
    expect(field).toHaveValue('')
    expect(await bridge.decisions.list('g1')).toMatchObject([
      { text: 'Ship the redline summary to legal on Friday', state: 'confirmed', madeBy: 'chad' },
    ])
  })

  it('a failed record keeps the text and says so', async () => {
    const onRecord = vi.fn().mockRejectedValue(new Error('disk full'))
    render(<Decisions decisions={[]} onRecord={onRecord} onConfirm={vi.fn()} onDismiss={vi.fn()} onOpenExternal={vi.fn()} />)
    const field = screen.getByRole('textbox', { name: 'Record a decision' })
    fireEvent.change(field, { target: { value: 'Keep it' } })
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full')
    expect(field).toHaveValue('Keep it')
  })
})

describe('Generated labels', () => {
  it('generated title shows its tag in the run header and card', () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'claude', generatedTitle: 'liability cap pushback', updateLine: 'drafted the redline summary' })
    const log = render(<RunLog imageUrl={imageUrl} runs={[r]} events={[]} />)
    const head = screen.getByRole('group', { name: 'Run Claude · Opus 5.5 · High' })
    // Each generated line sits beside its own label.
    for (const text of ['liability cap pushback', 'drafted the redline summary']) {
      const line = within(head).getByText(text).parentElement!
      expect(within(line).getByText('Generated')).toBeInTheDocument()
    }
    log.unmount()

    const g = goal({ id: 'g1', title: 'Vendor contract', updateLine: 'drafted the redline summary' })
    render(<Board goals={[g]} onOpen={vi.fn()} />)
    const card = screen.getByRole('listitem')
    expect(within(card).getByText('drafted the redline summary')).toBeInTheDocument()
    expect(within(card).getByText('Generated')).toBeInTheDocument()
  })

  it('without a generated title the run header shows the plain title, untagged', () => {
    render(<RunLog imageUrl={imageUrl} runs={[run({ id: 'r1', goalId: 'g1', provider: 'claude', title: 'draft the Q4 summary for legal' })]} events={[]} />)
    const head = screen.getByRole('group', { name: 'Run Claude · Opus 5.5 · High' })
    expect(within(head).getByText('draft the Q4 summary for legal')).toBeInTheDocument()
    expect(within(head).queryByText('Generated')).not.toBeInTheDocument()
  })

  it('without housekeeping text, no Generated tag shows', () => {
    render(<RunLog imageUrl={imageUrl} runs={[run({ id: 'r1', goalId: 'g1', provider: 'claude' })]} events={[]} />)
    render(<Board goals={[goal({ id: 'g1', title: 'Vendor contract' })]} onOpen={vi.fn()} />)
    expect(screen.queryByText('Generated')).not.toBeInTheDocument()
  })
})
