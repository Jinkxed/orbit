import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { flushSync } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { Board, usePreviousFold } from '../../src/renderer/board/Board'
import type { BoardOrder, BoardProps } from '../../src/renderer/board/Board'
import { matchesHost } from '../../src/renderer/board/HostFilter'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { EMPTY_LAYOUT, keptOnBoard } from '../../src/shared/board'
import { sessionFamilies } from '../../src/shared/outside'
import type { BoardGroup, BoardLayout, OutsideRow, SessionStep } from '../../src/shared/types'
import { goal, memorySettings, outsideRow } from './helpers'
import { fakeJobs } from '../fakeJobs'

const goals = [
  goal({ id: 'a', title: 'Vendor contract', status: 'needs_you', summary: 'Draft review needs you' }),
  goal({ id: 'b', title: 'Data migration', status: 'working', summary: 'Backfill running' }),
  goal({ id: 'c', title: 'Launch notes', status: 'done', doneAt: '2026-11-24T10:00:00.000Z', lastActivityAt: '2026-11-24T09:00:00.000Z' }),
  goal({ id: 'e', title: 'Hiring plan', status: 'ready_to_review', lastActivityAt: new Date(Date.now() - 3_600_000).toISOString() }),
  goal({ id: 'f', title: 'Pricing archive', status: 'ready', lastActivityAt: new Date(Date.now() - 5 * 86_400_000).toISOString() }),
]

type BoardOfProps = Omit<BoardProps, 'families'> & { outside?: OutsideRow[] }

/** Pins the clock at `now` (Date and the timers a turn's time ticks on), so a card's running time reads exactly. */
function clockAt(now: number) {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(now)
}

/** The board as the shell feeds it: its rows folded into families, kept by the layout's pins. */
function BoardOf({ outside = [], ...props }: BoardOfProps) {
  return <Board {...props} families={sessionFamilies(outside, props.now ?? Date.now(), keptOnBoard(props.layout ?? EMPTY_LAYOUT))} />
}

describe('Board', () => {
  it('shows the four columns in order, oldest work first', () => {
    render(<BoardOf goals={goals} onOpen={vi.fn()} />)
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(['Previous work', 'Recent · Idle', 'Working', 'Needs you'])
  })

  it('places goals by status and time: recent or previous by activity, done goals in previous work, new output marked', () => {
    render(<BoardOf goals={goals} onOpen={vi.fn()} />)
    const col = (name: string) => within(screen.getByRole('region', { name }))
    expect(col('Working').getByText('Data migration')).toBeInTheDocument()
    const hiring = col('Recent · Idle').getByRole('button', { name: 'Open Hiring plan' })
    expect(within(hiring).getByText('New output')).toBeInTheDocument()
    const archive = col('Previous work').getByRole('button', { name: 'Open Pricing archive' })
    expect(within(archive).queryByText('New output')).not.toBeInTheDocument()
    // A done goal stays on the board, in Previous work, its check lit.
    expect(col('Previous work').getByRole('button', { name: 'Mark Launch notes done' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('board places goal in Needs you column when status needs_you', () => {
    render(<BoardOf goals={goals} onOpen={vi.fn()} />)
    const needsYou = screen.getByRole('region', { name: 'Needs you' })
    expect(within(needsYou).getByText('Vendor contract')).toBeInTheDocument()
    expect(within(needsYou).getByText('Draft review needs you')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Working' })).queryByText('Vendor contract')).not.toBeInTheDocument()
  })

  it('the check marks a goal done or reopens it', () => {
    const onMarkDone = vi.fn()
    const onReopen = vi.fn()
    render(<BoardOf goals={goals} onOpen={vi.fn()} onMarkDone={onMarkDone} onReopen={onReopen} />)
    const working = within(screen.getByRole('region', { name: 'Working' }))
    const check = working.getByRole('button', { name: 'Mark Data migration done' })
    fireEvent.mouseEnter(check.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Mark done')
    fireEvent.click(check)
    expect(onMarkDone).toHaveBeenCalledWith('b')
    fireEvent.click(within(screen.getByRole('region', { name: 'Previous work' })).getByRole('button', { name: 'Mark Launch notes done' }))
    expect(onReopen).toHaveBeenCalledWith('c')
  })

  it('clicking a card selects its tab, re-opening a closed tab', async () => {
    const bridge = createFixtureBridge({
      goals: [goal({ id: 'a', title: 'Vendor contract', tabOpen: false }), goal({ id: 'b', title: 'Data migration', tabPosition: 1 })],
      settings: { 'ui.selected': 'board' },
    })
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Recent · Idle' })
    expect(screen.queryByRole('tab', { name: /Vendor contract/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Open Vendor contract/ }))
    await waitFor(() => expect(screen.getByRole('tab', { name: /Vendor contract/ })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.getByRole('heading', { name: 'Vendor contract' })).toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).toBe('a')
  })
})

/** A group member's own row: what drags it (its list item also holds its unfolded side sessions). */
const memberRow = (member: HTMLElement) => member.firstElementChild as HTMLElement

describe('Board tracks outside sessions', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
  const NOW = Date.parse('2026-11-30T12:00:00Z')
  const at = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString()
  /** A turn that began this many seconds before NOW, as a step's start. */
  const begun = (secsAgo: number) => new Date(NOW - secsAgo * 1000).toISOString()
  const session = (over: Partial<OutsideRow> & Pick<OutsideRow, 'id'>): OutsideRow =>
    outsideRow({ folder: '~/work/vale', lastActivityAt: at(2), recordActivityAt: at(2), ...over })
  const outside = [
    session({ id: 'w', title: 'Vale development', lastTurn: 'in_progress' }),
    session({ id: 'q', firstMessage: 'Quiet ask', lastTurn: 'in_progress', recordActivityAt: at(45) }),
    // Silent as long, but its Claude process runs: a long command, still working.
    session({ id: 'lc', firstMessage: 'Long command', lastTurn: 'in_progress', recordActivityAt: at(45), processRunning: true }),
    session({ id: 'r', provider: 'codex', firstMessage: 'Finished ask', folder: '~/Documents/research/legal' }),
    session({ id: 'o', firstMessage: 'Old ask', lastActivityAt: at(60 * 30), recordActivityAt: at(60 * 30) }),
    session({ id: 'x', firstMessage: 'Ancient ask', lastActivityAt: at(60 * 24 * 31), recordActivityAt: at(60 * 24 * 31) }),
    session({ id: 's', firstMessage: 'Seen ask', seenAt: at(1) }),
  ]
  const setup = (over: Partial<BoardOfProps> = {}) => {
    const props = {
      onFileRow: vi.fn(async () => {}),
      onSetRowDone: vi.fn(async () => {}),
      onCreateGoalForOutside: vi.fn(async (input: { title: string }) => goal({ id: 'made', title: input.title })),
      ...over,
    }
    render(<BoardOf goals={goals} onOpen={vi.fn()} outside={outside} now={NOW} {...props} />)
    const col = (name: string) => within(screen.getByRole('region', { name }))
    return { ...props, col }
  }

  it('places each session in its live column with where and when, no filing needed', () => {
    const { col } = setup()
    const vale = col('Working').getByRole('listitem', { name: 'Vale development' })
    // The provider is a glyph, named for screen readers; the line reads folder and age.
    expect(within(vale).getByText('Claude')).toBeInTheDocument()
    expect(vale).toHaveTextContent('vale · 2m ago')
    // Working is never quiet: a turn gone silent with no process known to run it stopped, and shows its age in Recent.
    expect(col('Recent · Idle').getByRole('listitem', { name: 'Quiet ask' })).toHaveTextContent('45m ago')
    expect(screen.queryByText(/last seen working/i)).not.toBeInTheDocument()
    expect(col('Working').getByRole('listitem', { name: 'Long command' })).toBeInTheDocument()
    const finished = col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })
    expect(within(finished).getByText('Codex')).toBeInTheDocument()
    expect(finished).toHaveTextContent('legal · 2m ago')
    expect(col('Previous work').getByRole('listitem', { name: 'Old ask' })).toBeInTheDocument()
    // Quiet past 30 days: off the board.
    expect(screen.queryByRole('listitem', { name: 'Ancient ask' })).not.toBeInTheDocument()
    // Column counts include tracked sessions: Working has goal b and two sessions.
    expect(screen.getByRole('region', { name: 'Working' })).toHaveTextContent(/Working\s*3/)
  })

  it('each session shows where it is hosted at the right of its title bar, with a one-line title', () => {
    const { col } = setup()
    const vale = col('Working').getByRole('listitem', { name: 'Vale development' })
    const codex = col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })
    // Hovering the mark names the host right away.
    fireEvent.mouseEnter(vale.querySelector('[data-host]')!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Hosted by Anthropic')
    fireEvent.mouseLeave(vale.querySelector('[data-host]')!)
    fireEvent.mouseEnter(codex.querySelector('[data-host]')!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Hosted by OpenAI')
    // The full title is the one-line title's tooltip.
    expect(within(codex).getByTitle('Finished ask')).toHaveTextContent('Finished ask')
  })

  it("the host mark's tooltip gives the card's cost at API prices, its side sessions' included", () => {
    const { col } = setup({
      outside: [
        ...outside,
        session({ id: 'p', firstMessage: 'Priced ask', cost: { usd: 5.2, unpriced: ['claude-next'], partial: false } }),
        session({ id: 'pc', firstMessage: 'Priced side', parentId: 'p', cost: { usd: 1.6, unpriced: [], partial: false } }),
        session({ id: 'u', firstMessage: 'Unpriced ask', cost: { usd: 0, unpriced: ['claude-next'], partial: false } }),
        // Only its side session used a model with no price.
        session({ id: 's', firstMessage: 'Side model ask', cost: { usd: 2, unpriced: [], partial: false } }),
        session({ id: 'sc', firstMessage: 'Side model side', parentId: 's', cost: { usd: 0.5, unpriced: ['side-model'], partial: false } }),
        // Its side session's records are not read yet: nothing so far.
        session({ id: 'r', firstMessage: 'Unread side ask', cost: { usd: 3, unpriced: [], partial: false } }),
        session({ id: 'rc', firstMessage: 'Unread side side', parentId: 'r', cost: { usd: 0, unpriced: [], partial: true } }),
        // Its side run never started (no native ref), so it has no cost and never will.
        session({ id: 'n', firstMessage: 'Unstarted side ask', cost: { usd: 3, unpriced: [], partial: false } }),
        session({ id: 'nc', firstMessage: 'Unstarted side side', parentId: 'n' }),
        // Its long record is still being read.
        session({ id: 'l', firstMessage: 'Long record ask', cost: { usd: 4.12, unpriced: [], partial: true } }),
        // Read through, to no cost at all.
        session({ id: 'z', firstMessage: 'Free ask', cost: { usd: 0, unpriced: [], partial: false } }),
      ],
    })
    /** What hovering a card's host mark shows, the tooltip's lines run together. */
    const hostTip = (name: string): string | null => {
      const card = col('Recent · Idle').getByRole('listitem', { name })
      fireEvent.mouseEnter(card.querySelector('[data-host]')!)
      const text = screen.getByRole('tooltip').textContent
      fireEvent.mouseLeave(card.querySelector('[data-host]')!)
      return text
    }
    const priced = col('Recent · Idle').getByRole('listitem', { name: 'Priced ask' })
    fireEvent.mouseEnter(priced.querySelector('[data-host]')!)
    const tip = within(screen.getByRole('tooltip'))
    expect(tip.getByText('Hosted by Anthropic')).toBeInTheDocument()
    expect(tip.getByText('$6.80 at API prices, side sessions included')).toBeInTheDocument()
    expect(tip.getByText('Not counted, no price yet: claude-next')).toBeInTheDocument()
    fireEvent.mouseLeave(priced.querySelector('[data-host]')!)
    // Screen readers hear the cost after the host's name.
    expect(within(priced).getByText(', $6.80 at API prices, side sessions included, Not counted, no price yet: claude-next')).toBeInTheDocument()

    const unpriced = col('Recent · Idle').getByRole('listitem', { name: 'Unpriced ask' })
    fireEvent.mouseEnter(unpriced.querySelector('[data-host]')!)
    expect(screen.getByRole('tooltip')).toHaveTextContent(/^Hosted by AnthropicCost not known for claude-next$/)
    fireEvent.mouseLeave(unpriced.querySelector('[data-host]')!)

    // A model only a side session used is named too.
    expect(hostTip('Side model ask')).toBe('Hosted by Anthropic$2.50 at API prices, side sessions includedNot counted, no price yet: side-model')
    // A side session not read yet: the total is so far, and no side session is in it yet.
    expect(hostTip('Unread side ask')).toBe('Hosted by Anthropic$3.00 at API prices so far')
    // A side run that can never be read: the total is final.
    expect(hostTip('Unstarted side ask')).toBe('Hosted by Anthropic$3.00 at API prices')
    expect(hostTip('Long record ask')).toBe('Hosted by Anthropic$4.12 at API prices so far')
    // Read through to no cost: nothing to say.
    expect(hostTip('Free ask')).toBe('Hosted by Anthropic')

    // A card with no cost read says only where it is hosted.
    const vale = col('Working').getByRole('listitem', { name: 'Vale development' })
    fireEvent.mouseEnter(vale.querySelector('[data-host]')!)
    expect(screen.getByRole('tooltip')).toHaveTextContent(/^Hosted by Anthropic$/)
    expect(within(vale).queryByText(/API prices/)).toBeNull()
  })

  it('a session started in a worktree shows a branch mark left of its host mark, naming the worktree and its folder', () => {
    const { col } = setup({
      outside: [...outside, session({ id: 't', firstMessage: 'Tree ask', worktree: { name: 'fix-login', path: '~/work/vale/.claude/worktrees/fix-login' } })],
    })
    const tree = col('Recent · Idle').getByRole('listitem', { name: 'Tree ask' })
    const mark = tree.querySelector('[data-worktree]')!
    // Left of the host mark, in the same corner.
    expect(mark.nextElementSibling).toBe(tree.querySelector('[data-host]'))
    expect(within(tree).getByText('In worktree fix-login')).toBeInTheDocument()
    fireEvent.mouseEnter(mark)
    const tip = within(screen.getByRole('tooltip'))
    expect(tip.getByText('Worktree fix-login')).toBeInTheDocument()
    expect(tip.getByText('~/work/vale/.claude/worktrees/fix-login')).toBeInTheDocument()
    // A session outside a worktree has no mark.
    expect(col('Working').getByRole('listitem', { name: 'Vale development' }).querySelector('[data-worktree]')).toBeNull()
  })

  it('a ticket chip sits before the title, and clicking it opens the ticket in Linear, not the thread', () => {
    const ticket = {
      id: 'INT-2548',
      title: 'Move migrations to Kysely',
      description: null,
      url: 'https://linear.app/sectionai/issue/INT-2548/move',
      status: 'In Progress',
      statusType: 'started' as const,
      updatedAt: null,
    }
    const onViewSession = vi.fn()
    const { col } = setup({ onViewSession, outside: [...outside, session({ id: 'k', firstMessage: 'Ticket ask', tickets: [ticket] })] })
    const card = col('Recent · Idle').getByRole('listitem', { name: 'Ticket ask' })
    const chip = within(card).getByRole('button', { name: 'Linear ticket INT-2548, In Progress' })
    const open = within(card).getByRole('button', { name: 'Open Ticket ask' })
    // Beside the title's button, never inside it, and before it.
    expect(open.contains(chip)).toBe(false)
    expect(chip.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // One ticket: a click opens its page in Linear, with no menu between.
    const openExternal = vi.fn(async () => {})
    vi.stubGlobal('orbit', { ...window.orbit, openExternal })
    fireEvent.click(chip)
    expect(openExternal).toHaveBeenCalledWith('https://linear.app/sectionai/issue/INT-2548/move')
    expect(within(card).queryByRole('menu')).toBeNull()
    expect(onViewSession).not.toHaveBeenCalled()
    // A card without tickets has no chip.
    expect(within(col('Working').getByRole('listitem', { name: 'Vale development' })).queryByRole('button', { name: /Linear ticket/ })).toBeNull()
  })

  it('new output is a marker on the card: seen or not, a session stays in its column', () => {
    const { col } = setup()
    expect(within(col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })).getByText('New output')).toBeInTheDocument()
    expect(within(col('Recent · Idle').getByRole('listitem', { name: 'Seen ask' })).queryByText('New output')).not.toBeInTheDocument()
  })

  it('shows status as an icon and color, and freshness as a band on recent titles', () => {
    const { col } = setup()
    const fresh = col('Working').getByRole('listitem', { name: 'Vale development' })
    const old = col('Previous work').getByRole('listitem', { name: 'Old ask' })
    expect(fresh.className).toMatch(/fresh/)
    expect(old.className).not.toMatch(/fresh/)
    expect(fresh.style.getPropertyValue('--card-status')).toBe('var(--status-working)')
    expect(old.style.getPropertyValue('--card-status')).toBe('var(--status-previous)')
    // Fresh means active in the last hour, measured from the record's newest write.
    cleanup()
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
       
        now={NOW}
        outside={[session({ id: 'in', firstMessage: 'Inside the hour', recordActivityAt: at(59) }), session({ id: 'out', firstMessage: 'Past the hour', recordActivityAt: at(61) })]}
      />,
    )
    expect(screen.getByRole('listitem', { name: 'Inside the hour' }).className).toMatch(/fresh/)
    expect(screen.getByRole('listitem', { name: 'Past the hour' }).className).not.toMatch(/fresh/)
  })

  it('a session whose turn ended with background jobs running is Working, labelled just Working', () => {
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session({ id: 'bg', firstMessage: 'Codex review running', jobs: fakeJobs(2) }),
          session({ id: 'bgc', firstMessage: 'Side review', parentId: 'bg', jobs: fakeJobs(1) }),
        ]}
      />,
    )
    const card = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Codex review running' })
    expect(card).toHaveTextContent('vale · Working · 2m ago')
    expect(card.style.getPropertyValue('--card-status')).toBe('var(--status-working)')
    // The card counts its side session's job too.
    expect(within(card).getByTitle('Working in background: 3 jobs')).toBeInTheDocument()
  })

  it("the Working column's icon spins only while a card in it is working, not when empty or only in background", () => {
    const headIcon = () => screen.getByRole('heading', { name: 'Working' }).parentElement!.querySelector('svg')!
    const spins = () => /spin/.test(headIcon().getAttribute('class') ?? '')
    const board = (outside: OutsideRow[]) => <BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={outside} />
    const { rerender } = render(board([]))
    expect(spins()).toBe(false)
    rerender(board([session({ id: 'bg', firstMessage: 'Codex review running', jobs: fakeJobs(2) })]))
    expect(within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Codex review running' })).toBeInTheDocument()
    expect(spins()).toBe(false)
    rerender(board([session({ id: 'bg', firstMessage: 'Codex review running', jobs: fakeJobs(2) }), session({ id: 'w', title: 'Vale development', lastTurn: 'in_progress' })]))
    expect(spins()).toBe(true)
  })

  it("a card in background says only Working on its line and names its jobs (its side sessions' too) on hover", () => {
    const job = (id: string, name: string) => ({ id, kind: 'agent' as const, name, startedAt: null, activity: null })
    const { rerender } = render(
      <BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session({ id: 'one', firstMessage: 'One job', jobs: [job('a1', 'Build approval box')] })]} />,
    )
    let card = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'One job' })
    expect(card).toHaveTextContent('vale · Working · 2m ago')
    expect(card).not.toHaveTextContent('Build approval box')
    expect(within(card).getByTitle('Working in background: Build approval box')).toBeInTheDocument()
    rerender(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session({ id: 'two', firstMessage: 'Two jobs', jobs: [job('a1', 'Build approval box')] }),
          session({ id: 'side', firstMessage: 'Side', parentId: 'two', jobs: [job('b1', 'codex review')] }),
        ]}
      />,
    )
    card = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Two jobs' })
    expect(card).toHaveTextContent('vale · Working · 2m ago')
    expect(card).not.toHaveTextContent('codex review')
    expect(within(card).getByTitle('Working in background: 2 jobs: Build approval box, codex review')).toBeInTheDocument()
  })

  it('clicking a card opens its thread in Orbit; the out-arrow opens it in its app', async () => {
    const onOpenOutside = vi.fn(async () => {})
    const onViewSession = vi.fn()
    const rows = [
      session({ id: 'app', firstMessage: 'In Claude desktop' }),
      session({ id: 'cx', provider: 'codex', firstMessage: 'In Codex', opensIn: 'codex' }),
      session({ id: 'term', firstMessage: 'In a terminal', opensIn: null, resumeCommand: 'claude --resume 1234' }),
    ]
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} onOpenOutside={onOpenOutside} onViewSession={onViewSession} outside={rows} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open In Claude desktop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open In a terminal' }))
    expect(onViewSession.mock.calls.map(([row]) => row.id)).toEqual(['app', 'term'])
    expect(onOpenOutside).not.toHaveBeenCalled()

    const claudeOut = screen.getByRole('button', { name: 'Open In Claude desktop in Claude' })
    fireEvent.mouseEnter(claudeOut.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Open in Claude')
    fireEvent.mouseLeave(claudeOut.parentElement!)
    const codexOut = screen.getByRole('button', { name: 'Open In Codex in Codex' })
    fireEvent.mouseEnter(codexOut.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Open in Codex')
    fireEvent.click(claudeOut)
    fireEvent.click(codexOut)
    await waitFor(() => expect(vi.mocked(onOpenOutside).mock.calls).toEqual([['app'], ['cx']]))
    expect(onViewSession).toHaveBeenCalledTimes(2)
    // A terminal session has no app to open: no out-arrow.
    expect(within(screen.getByRole('listitem', { name: 'In a terminal' })).queryByRole('button', { name: /in Claude$/ })).not.toBeInTheDocument()
    // The card body and the out-arrow are siblings, never a button inside a button.
    for (const b of screen.getAllByRole('button')) expect(b.querySelector('button')).toBeNull()
  })

  it("a live working card times its turn in place of its age, every second, its latest step on hover; a stale or finished one keeps its age", () => {
    clockAt(NOW)
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session({ id: 'w', title: 'Vale development', lastTurn: 'in_progress', step: { tool: { name: 'Edit', summary: '/Users/c/work/vale/src/collector.ts' }, text: null, startedAt: begun(72) } }),
          session({ id: 'c', provider: 'codex', title: 'Seat counts', lastTurn: 'in_progress', step: { tool: { name: 'shell', summary: 'pnpm test --run' }, text: null, startedAt: begun(42) } }),
          session({ id: 'l', title: 'Long haul', lastTurn: 'in_progress', step: { tool: null, text: 'Checking the empty state next.', startedAt: begun(64 * 60 + 30) } }),
          session({ id: 'n', title: 'Just sent', lastTurn: 'in_progress', step: { tool: null, text: null, startedAt: begun(3) } }),
          session({ id: 'u', title: 'Start unknown', lastTurn: 'in_progress', step: { tool: null, text: 'Reading the board.' } }),
          session({ id: 'q', title: 'Quiet ask', lastTurn: 'in_progress', recordActivityAt: at(45), step: { tool: { name: 'Read', summary: 'a.ts' }, text: null, startedAt: begun(50 * 60) } }),
          session({ id: 'f', title: 'Finished ask', step: { tool: { name: 'Read', summary: 'b.ts' }, text: null, startedAt: begun(5 * 60) } }),
          session({ id: 'p', title: 'Build the feature' }),
          session({ id: 'k', title: 'Collapse previous', parentId: 'p', lastTurn: 'in_progress', step: { tool: { name: 'Grep', summary: 'foldPrevious' }, text: null, startedAt: begun(9) } }),
        ]}
      />,
    )
    const card = (name: string) => screen.getByRole('listitem', { name })
    // The time in place of the age; the step is read to screen readers after it, never shown on the line.
    expect(card('Vale development')).toHaveTextContent('vale · Working 1m 12s, Edit collector.ts')
    expect(card('Vale development')).not.toHaveTextContent('2m ago')
    expect(card('Seat counts')).toHaveTextContent('vale · Working 42s, Ran pnpm test --run')
    // From an hour, hours and minutes.
    expect(card('Long haul')).toHaveTextContent('vale · Working 1h 4m, Checking the empty state next.')
    // A turn that has shown no step yet is timed all the same; one whose start is unknown just says it works.
    expect(card('Just sent')).toHaveTextContent(/vale · Working 3s$/)
    expect(card('Start unknown')).toHaveTextContent('vale · Working, Reading the board.')
    // Hover names the step in full, the file's name rather than its path.
    fireEvent.mouseEnter(within(card('Vale development')).getByText('Working 1m 12s'))
    expect(screen.getByRole('tooltip')).toHaveTextContent('Edit collector.ts')
    fireEvent.mouseLeave(within(card('Vale development')).getByText('Working 1m 12s'))
    // It moves on every second.
    act(() => vi.advanceTimersByTime(1000))
    expect(card('Vale development')).toHaveTextContent('vale · Working 1m 13s')
    expect(card('Just sent')).toHaveTextContent(/vale · Working 4s$/)
    // Stopped (silent, no process known to run it) and finished: their age, whatever step a late read left.
    expect(card('Quiet ask')).toHaveTextContent('45m ago')
    expect(card('Quiet ask')).not.toHaveTextContent('Working')
    expect(card('Finished ask')).toHaveTextContent('vale · 2m ago')
    expect(card('Finished ask')).not.toHaveTextContent('Working')
    // A card working through a side session times that session's turn, and so does the side session's own row.
    const parent = card('Build the feature')
    expect(parent).toHaveTextContent('vale · Working 10s, Search foldPrevious')
    // Opened half a second later, the row reads the same clock as its card: the two never show different seconds.
    act(() => vi.advanceTimersByTime(500))
    fireEvent.click(within(parent).getByRole('button', { name: '1 side session' }))
    const row = within(within(parent).getByRole('list', { name: 'Side sessions' })).getByRole('listitem')
    expect(row).toHaveTextContent('Collapse previousWorking 10s, Search foldPrevious')
    expect(row).not.toHaveTextContent('2m ago')
    act(() => vi.advanceTimersByTime(500))
    expect(parent).toHaveTextContent('vale · Working 11s')
    expect(row).toHaveTextContent('Collapse previousWorking 11s')
  })

  it("a card working only through a side session times that session's turn, not one its own stale turn left", () => {
    clockAt(NOW)
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session({ id: 'p', title: 'Build the feature', lastTurn: 'in_progress', recordActivityAt: at(45), step: { tool: { name: 'Read', summary: 'a.ts' }, text: null, startedAt: begun(50 * 60) } }),
          session({ id: 'k', title: 'Collapse previous', parentId: 'p', lastTurn: 'in_progress', step: { tool: { name: 'Grep', summary: 'foldPrevious' }, text: null, startedAt: begun(9) } }),
        ]}
      />,
    )
    const parent = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Build the feature' })
    expect(parent).toHaveTextContent('vale · Working 9s, Search foldPrevious')
    expect(parent).not.toHaveTextContent('Read a.ts')
  })

  it('a card in Needs you keeps its age, though a side session of its own still works', () => {
    clockAt(NOW)
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session({ id: 'p', title: 'Build the feature' }),
          session({ id: 'a', title: 'Add the hook', parentId: 'p', needsYou: true, waitingReason: 'text' }),
          session({ id: 'k', title: 'Collapse previous', parentId: 'p', lastTurn: 'in_progress', step: { tool: { name: 'Grep', summary: 'foldPrevious' }, text: null, startedAt: begun(9) } }),
        ]}
      />,
    )
    const parent = within(screen.getByRole('region', { name: 'Needs you' })).getByRole('listitem', { name: 'Build the feature' })
    expect(parent).not.toHaveTextContent('Working')
    expect(parent).toHaveTextContent('2m ago')
    // The working side session's own row still times its turn.
    fireEvent.click(within(parent).getByRole('button', { name: '2 side sessions' }))
    expect(within(parent).getByRole('list', { name: 'Side sessions' })).toHaveTextContent('Working 9s, Search foldPrevious')
  })

  it('a working card with neither a turn start nor a step that says anything keeps its age', () => {
    clockAt(NOW)
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session({ id: 'b', title: 'Blank step', lastTurn: 'in_progress', step: { tool: null, text: '  ' } }),
          session({ id: 'e', title: 'Empty step', lastTurn: 'in_progress', step: {} as SessionStep }),
          session({ id: 'p', title: 'Build the feature', lastTurn: 'in_progress', step: { tool: null, text: '   ' } }),
          session({ id: 'k', title: 'Collapse previous', parentId: 'p', lastTurn: 'in_progress', step: { tool: { name: 'Grep', summary: 'foldPrevious' }, text: null, startedAt: begun(9) } }),
        ]}
      />,
    )
    const card = (name: string) => screen.getByRole('listitem', { name })
    expect(card('Blank step')).toHaveTextContent('vale · 2m ago')
    expect(card('Empty step')).toHaveTextContent('vale · 2m ago')
    // A blank step of its own gives way to its working side session's turn.
    expect(card('Build the feature')).toHaveTextContent('vale · Working 9s, Search foldPrevious')
  })

  it('a card whose turn ended while background jobs run keeps its jobs line, not a turn a late read left', () => {
    clockAt(NOW)
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[session({ id: 'bg', title: 'Codex review running', jobs: fakeJobs(2), step: { tool: { name: 'Bash', summary: 'codex review' }, text: null, startedAt: begun(60) } })]}
      />,
    )
    const card = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Codex review running' })
    expect(card).toHaveTextContent('vale · Working · 2m ago')
    expect(card).not.toHaveTextContent('Working 1m')
    expect(card).not.toHaveTextContent('Bash codex review')
  })

  it('side sessions sit under the session that started them, collapsed to a count until opened', async () => {
    const onOpenOutside = vi.fn(async () => {})
    const onViewSession = vi.fn()
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        onOpenOutside={onOpenOutside}
        onViewSession={onViewSession}
        outside={[
          session({ id: 'p', title: 'Build the feature' }),
          session({ id: 'c1', title: 'Collapse previous', parentId: 'p', lastTurn: 'in_progress' }),
          session({ id: 'c2', title: 'Child sessions', parentId: 'p', recordActivityAt: at(10) }),
        ]}
      />,
    )
    // One card: the parent, lifted to Working by its working child; children have no card of their own.
    const working = within(screen.getByRole('region', { name: 'Working' }))
    const card = working.getByRole('listitem', { name: 'Build the feature' })
    expect(screen.queryByRole('listitem', { name: 'Collapse previous' })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Working' })).toHaveTextContent(/Working\s*1/)
    const toggle = within(card).getByRole('button', { name: '2 side sessions' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(within(card).queryByRole('button', { name: 'Open Child sessions in Claude' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const list = within(card).getByRole('list', { name: 'Side sessions' })
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      expect.stringContaining('Collapse previous'),
      expect.stringContaining('Child sessions'),
    ])
    // A side session's title opens its thread in Orbit; its out-arrow opens it in its app.
    fireEvent.click(within(list).getByRole('button', { name: 'Open Child sessions' }))
    expect(onViewSession.mock.calls.map(([row]) => row.id)).toEqual(['c2'])
    expect(onOpenOutside).not.toHaveBeenCalled()
    fireEvent.click(within(list).getByRole('button', { name: 'Open Child sessions in Claude' }))
    await waitFor(() => expect(onOpenOutside).toHaveBeenCalledWith('c2'))
    expect(onViewSession).toHaveBeenCalledTimes(1)
    // The toggle, the titles and the out-arrows are siblings, never a button inside a button.
    for (const b of within(card).getAllByRole('button')) expect(b.querySelector('button')).toBeNull()
  })

  it('a side session waiting on Chad brings its parent into Needs you, naming the child', () => {
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[session({ id: 'p', title: 'Build the feature' }), session({ id: 'c', title: 'Approve the schema', parentId: 'p', needsYou: true })]}
      />,
    )
    const card = within(screen.getByRole('region', { name: 'Needs you' })).getByRole('listitem', { name: 'Build the feature' })
    expect(card).toHaveTextContent('Waiting on you in Approve the schema')
    expect(within(card).getByRole('button', { name: '1 side session' })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'Mark Build the feature done' })).toHaveAttribute('aria-pressed', 'false')
    cleanup()
    // Marked done itself: the lifted card's check still reads done (so no fresh band), and its age is its newest side session's.
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session({ id: 'p', title: 'Build the feature', markedDoneAt: at(0), lastActivityAt: at(180), recordActivityAt: at(180) }),
          session({ id: 'c', title: 'Approve the schema', parentId: 'p', needsYou: true, lastActivityAt: at(1), recordActivityAt: at(1) }),
        ]}
      />,
    )
    const lifted = within(screen.getByRole('region', { name: 'Needs you' })).getByRole('listitem', { name: 'Build the feature' })
    expect(within(lifted).getByRole('button', { name: 'Mark Build the feature done' })).toHaveAttribute('aria-pressed', 'true')
    expect(lifted).toHaveTextContent('1m ago')
  })

  it('add to goal files the session under the goal picked', async () => {
    const { col, onFileRow } = setup()
    const card = col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })
    fireEvent.click(within(card).getByRole('button', { name: 'Add Finished ask to a goal' }))
    // Open goals only, then a new one.
    expect(within(card).getAllByRole('menuitem').map((o) => o.textContent)).toEqual(['Vendor contract', 'Data migration', 'Hiring plan', 'Pricing archive', 'New goal…'])
    fireEvent.click(within(card).getByRole('menuitem', { name: 'Data migration' }))
    await waitFor(() => expect(onFileRow).toHaveBeenCalledWith(expect.objectContaining({ id: 'r' }), 'b'))
  })

  it('the check marks a session done, moving it to previous work, and marks it not done again', async () => {
    const onSetRowDone = vi.fn(async () => {})
    const { col } = setup({ onSetRowDone })
    const finished = col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })
    const check = within(finished).getByRole('button', { name: 'Mark Finished ask done' })
    expect(check).toHaveAttribute('aria-pressed', 'false')
    fireEvent.mouseEnter(check.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Mark done')
    fireEvent.click(check)
    await waitFor(() => expect(onSetRowDone).toHaveBeenCalledWith(expect.objectContaining({ id: 'r' }), true))
    cleanup()
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        onSetRowDone={onSetRowDone}
        outside={[session({ id: 'm', firstMessage: 'Marked ask', markedDoneAt: at(1) })]}
      />,
    )
    const marked = within(screen.getByRole('region', { name: 'Previous work' })).getByRole('listitem', { name: 'Marked ask' })
    // Marked done a minute ago: not highlighted as fresh.
    expect(marked.className).not.toMatch(/fresh/)
    const pressed = within(marked).getByRole('button', { name: 'Mark Marked ask done' })
    expect(pressed).toHaveAttribute('aria-pressed', 'true')
    fireEvent.mouseEnter(pressed.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Move back to recent work')
    fireEvent.click(pressed)
    await waitFor(() => expect(onSetRowDone).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'm' }), false))
  })

  it('the add to goal button says what it does on hover', () => {
    const { col } = setup()
    const trigger = within(col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })).getByRole('button', { name: 'Add Finished ask to a goal' })
    fireEvent.mouseEnter(trigger.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Add to goal')
  })

  it('the add to goal menu takes focus and works from the keyboard', async () => {
    const { col, onFileRow } = setup()
    const card = col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })
    const trigger = within(card).getByRole('button', { name: 'Add Finished ask to a goal' })
    fireEvent.click(trigger)
    const menu = within(card).getByRole('menu', { name: 'Add to goal' })
    expect(menu).toHaveFocus()
    // Escape closes and gives focus back to the icon.
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(within(card).queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    // Arrow down to the second goal, Enter files there.
    fireEvent.click(trigger)
    const again = within(card).getByRole('menu', { name: 'Add to goal' })
    fireEvent.keyDown(again, { key: 'ArrowDown' })
    fireEvent.keyDown(again, { key: 'Enter' })
    await waitFor(() => expect(onFileRow).toHaveBeenCalledWith(expect.objectContaining({ id: 'r' }), 'b'))
  })

  it('new goal starts from the folder name, files the session, and a retry never makes a second goal', async () => {
    const onFileRow = vi.fn().mockRejectedValueOnce(new Error('Placeholder failure')).mockResolvedValue(undefined)
    const { col, onCreateGoalForOutside } = setup({ onFileRow })
    const card = col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })
    fireEvent.click(within(card).getByRole('button', { name: 'Add Finished ask to a goal' }))
    fireEvent.click(within(card).getByRole('menuitem', { name: 'New goal…' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('textbox', { name: 'Title' })).toHaveValue('legal')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create goal' }))
    expect(await within(dialog).findByText('Placeholder failure')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create goal' }))
    await waitFor(() => expect(onFileRow).toHaveBeenCalledTimes(2))
    expect(vi.mocked(onCreateGoalForOutside)).toHaveBeenCalledTimes(1)
    expect(onFileRow).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'r' }), 'made')
  })
})

describe('Board on the fixture bridge', () => {
  it('shows tracked sessions in their columns, with no way to hide them', async () => {
    const bridge = createFixtureBridge({
      goals: [],
      settings: { 'ui.selected': 'board' },
      outside: [
        outsideRow({ id: 's1', title: 'Vale development', firstMessage: 'Placeholder', folder: '~/work/vale', lastTurn: 'in_progress' }),
      ],
    })
    render(<App bridge={bridge} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    expect(await within(working).findByRole('listitem', { name: 'Vale development' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Hide / })).not.toBeInTheDocument()
  })

  it('a goal working in background shows the hourglass and its jobs on its card and in its view', async () => {
    const bg = goal({ id: 'gbg', title: 'Collector branch', status: 'working', background: 2, summary: 'Review gate working in background' })
    const bridge = createFixtureBridge({ goals: [bg], settings: { 'ui.selected': 'board' } })
    render(<App bridge={bridge} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    const open = await within(working).findByRole('button', { name: 'Open Collector branch' })
    expect(within(open).getByTitle('Working in background: 2 jobs')).toBeInTheDocument()
    expect(open).toHaveTextContent('Review gate working in background')
    fireEvent.click(open)
    const header = await screen.findByRole('heading', { name: 'Collector branch', level: 1 })
    const status = within(header.closest('header')!).getByTitle('Working in background: 2 jobs')
    expect(status).toHaveTextContent('Working')
  })

  it('a goal working in background names its jobs on hover only, never on its card line', async () => {
    const bg = goal({ id: 'gnamed', title: 'Collector branch', status: 'working', background: 2, jobs: ['Build approval box', 'codex review'], summary: 'Review gate working in background' })
    render(<App bridge={createFixtureBridge({ goals: [bg], settings: { 'ui.selected': 'board' } })} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    const open = await within(working).findByRole('button', { name: 'Open Collector branch' })
    expect(within(open).getByTitle('Working in background: 2 jobs: Build approval box, codex review')).toBeInTheDocument()
    expect(open).not.toHaveTextContent('Build approval box')
    fireEvent.click(open)
    const header = await screen.findByRole('heading', { name: 'Collector branch', level: 1 })
    const status = within(header.closest('header')!).getByTitle('Working in background: 2 jobs: Build approval box, codex review')
    expect(status).toHaveTextContent('Working')
    // A screen reader hears the count, never the names: the titled label is hidden from it.
    expect(status).toHaveAttribute('aria-hidden', 'true')
    expect(within(header.closest('header')!).getByText('Working in background: 2 jobs')).toBeInTheDocument()
  })

  it('the sample shows a card working in background with a side session also in it', async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    const card = await within(working).findByRole('listitem', { name: 'Vale: review gate' })
    expect(card).toHaveTextContent('Working · 4m ago')
    expect(card).not.toHaveTextContent('codex review')
    expect(within(card).getByTitle('Working in background: 2 jobs: codex review, Build approval box')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '1 side session' })).toBeInTheDocument()
  })
})

describe('Board card tools on the fixture bridge', () => {
  it('the sample shows a pinned session first in its column and the Orbit UI group lifted by its waiting member', async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    const recent = await screen.findByRole('region', { name: 'Recent · Idle' })
    await within(recent).findByRole('button', { name: 'Unpin Pull the public pricing pages into a table' })
    expect(within(recent).getAllByRole('listitem')[0]).toHaveAccessibleName('Pull the public pricing pages into a table')
    const group = within(screen.getByRole('region', { name: 'Needs you' })).getByRole('listitem', { name: 'Orbit UI' })
    expect(group).toHaveTextContent('Waiting on you in Orbit: approval signal')
    const members = within(group).getByRole('list', { name: 'Sessions in Orbit UI' })
    expect(within(members).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Orbit: child sessions', 'Orbit: card tools'])
    // The member with side sessions counts them on its row, folded until "+3" opens them under it.
    const toggle = within(members).getByRole('button', { name: '+3 side sessions' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(within(members).queryByRole('list', { name: 'Side sessions of Orbit: child sessions' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const parent = within(members).getByRole('listitem', { name: 'Orbit: child sessions' })
    const sides = within(parent).getByRole('list', { name: 'Side sessions of Orbit: child sessions' })
    expect(within(sides).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      expect.stringContaining('Orbit: collapsible Previous work'),
      expect.stringContaining('Orbit: approval signal'),
      expect.stringContaining('Orbit: todo due dates'),
    ])
    // The other member has none to open.
    expect(within(within(members).getByRole('listitem', { name: 'Orbit: card tools' })).queryByRole('button', { name: /side session/ })).not.toBeInTheDocument()
    // The member drags by its own row; its side sessions do not drag it.
    expect(memberRow(parent)).toHaveAttribute('draggable', 'true')
    expect(parent).not.toHaveAttribute('draggable')
    for (const li of within(sides).getAllByRole('listitem')) expect(li.closest('[draggable="true"]')).toBeNull()
    // Every control is its own button: none nests.
    for (const b of within(parent).getAllByRole('button')) expect(b.querySelector('button')).toBeNull()
    // A side session's title opens its own thread.
    fireEvent.click(within(sides).getByRole('button', { name: 'Open Orbit: todo due dates' }))
    expect(await screen.findByRole('heading', { name: 'Orbit: todo due dates' })).toBeInTheDocument()
  })

  it('the app reloads the layout when the board broadcasts, and a card pin goes through the bridge', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    render(<App bridge={bridge} />)
    const pin = await screen.findByRole('button', { name: 'Pin Summarize three competitor onboarding flows' })
    fireEvent.click(pin)
    expect(await screen.findByRole('button', { name: 'Unpin Summarize three competitor onboarding flows' })).toHaveAttribute('aria-pressed', 'true')
    expect((await bridge.board.layout()).pinned).toEqual(['codex:fixture-o5', 'claude:fixture-o4'])
    // A change made elsewhere (another window, main) shows on its broadcast.
    await act(() => bridge.board.ungroup('group-orbit'))
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Orbit UI' })).not.toBeInTheDocument())
    expect(await screen.findByRole('listitem', { name: 'Orbit: card tools' })).toBeInTheDocument()
  })

  it('the fixture board groups, dissolves a group left with one member, and moves only pinned tabs among pinned tabs', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const events: string[] = []
    bridge.onChange((e) => events.push(e.kind))
    const g = await bridge.board.group(['claude:fixture-o1', 'claude:fixture-o2'], '  Vendor  ')
    expect(g.label).toBe('Vendor')
    expect((await bridge.board.layout()).groupOf).toMatchObject({ 'claude:fixture-o1': g.id, 'claude:fixture-o2': g.id })
    await bridge.board.pin(`group:${g.id}`, true)
    await bridge.board.leave('claude:fixture-o1')
    const after = await bridge.board.layout()
    expect(after.groups.map((x) => x.id)).not.toContain(g.id)
    expect(after.groupOf['claude:fixture-o2']).toBeUndefined()
    expect(after.pinned).toEqual(['codex:fixture-o5'])
    await bridge.board.pin('goal:vendor', true)
    // A key, or a key to move before, that is not pinned is refused.
    await expect(bridge.board.movePin('claude:fixture-o1', null)).rejects.toThrow()
    await expect(bridge.board.movePin('goal:vendor', 'claude:fixture-o1')).rejects.toThrow()
    await bridge.board.movePin('goal:vendor', 'codex:fixture-o5')
    expect((await bridge.board.layout()).pinned).toEqual(['goal:vendor', 'codex:fixture-o5'])
    await bridge.board.movePin('goal:vendor', null)
    expect((await bridge.board.layout()).pinned).toEqual(['codex:fixture-o5', 'goal:vendor'])
    await expect(bridge.board.group(['claude:fixture-o1'], 'Solo')).rejects.toThrow()
    await expect(bridge.board.rename('group-orbit', '   ')).rejects.toThrow()
    // One broadcast per write that went through: group, pin, leave, pin, and the two moves.
    expect(events.filter((k) => k === 'board')).toHaveLength(6)
  })
})

describe('Board host filter', () => {
  const NOW = Date.parse('2026-11-30T12:00:00Z')
  const recent = new Date(NOW - 60_000).toISOString()
  const filterGoals = [
    goal({ id: 'cl', title: 'Claude goal', providers: ['claude'], lastActivityAt: recent }),
    goal({ id: 'cx', title: 'Codex goal', providers: ['codex'], lastActivityAt: recent }),
    goal({ id: 'both', title: 'Mixed goal', providers: ['claude', 'codex'], lastActivityAt: recent }),
    goal({ id: 'none', title: 'Unstarted goal', providers: [], lastActivityAt: recent }),
  ]
  const row = (id: string, provider: OutsideRow['provider'], title: string): OutsideRow =>
    outsideRow({ id, provider, title, folder: '~/work', lastActivityAt: recent, opensIn: provider })
  const sessions = [row('s1', 'claude', 'Claude session'), row('s2', 'codex', 'Codex session')]
  const show = () => render(<BoardOf goals={filterGoals} onOpen={vi.fn()} outside={sessions} now={NOW} />)
  const titles = () => within(screen.getByRole('region', { name: 'Recent · Idle' })).getAllByRole('listitem').map((li) => li.textContent ?? '')
  const shown = (name: string) => titles().some((t) => t.includes(name))

  it('shows everything until a host is picked; a host shows only its sessions and the goals whose runs used it', () => {
    show()
    expect(titles()).toHaveLength(6)
    const openai = screen.getByRole('button', { name: 'OpenAI only' })
    fireEvent.mouseEnter(openai.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Show only OpenAI')
    fireEvent.click(openai)
    expect(openai).toHaveAttribute('aria-pressed', 'true')
    expect(['Codex goal', 'Mixed goal', 'Codex session'].every(shown)).toBe(true)
    expect(['Claude goal', 'Unstarted goal', 'Claude session'].some(shown)).toBe(false)
    expect(within(screen.getByRole('region', { name: 'Recent · Idle' })).getByText('3')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    expect(openai).toHaveAttribute('aria-pressed', 'false')
    expect(['Claude goal', 'Mixed goal', 'Claude session'].every(shown)).toBe(true)
    expect(shown('Codex session')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    expect(titles()).toHaveLength(6)
  })

  it('remembers the host across a restart, and starts unfiltered when storage fails', () => {
    show()
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    cleanup()
    show()
    expect(screen.getByRole('button', { name: 'OpenAI only' })).toHaveAttribute('aria-pressed', 'true')
    expect(shown('Claude session')).toBe(false)
    cleanup()

    const get = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })
    const set = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })
    show()
    expect(titles()).toHaveLength(6)
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(shown('Claude session')).toBe(false)
    get.mockRestore()
    set.mockRestore()
  })

  it('lists every provider, Gemini as Google: a pick shows only Gemini work, and is remembered across a restart', () => {
    const withGemini = [...sessions, row('s3', 'gemini', 'Gemini session')]
    const showAll = () => render(<BoardOf goals={filterGoals} onOpen={vi.fn()} outside={withGemini} now={NOW} />)
    showAll()
    const hosts = within(screen.getByRole('group', { name: 'Filter by host' })).getAllByRole('button')
    expect(hosts.map((b) => b.getAttribute('aria-label'))).toEqual(['Anthropic only', 'OpenAI only', 'Google only'])
    fireEvent.mouseEnter(hosts[2]!.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Show only Google')
    fireEvent.click(hosts[2]!)
    expect(titles().map((t) => t.includes('Gemini session'))).toEqual([true])
    cleanup()
    showAll()
    expect(screen.getByRole('button', { name: 'Google only' })).toHaveAttribute('aria-pressed', 'true')
    expect(shown('Gemini session')).toBe(true)
    expect(shown('Claude session') || shown('Codex session')).toBe(false)
  })

  it('the ChatGPT dot has no mark of its own: its session and the goals it ran in show under OpenAI, not Anthropic', () => {
    const withDot = [...sessions, row('s4', 'dot', 'Pip')]
    const dotGoals = [...filterGoals, goal({ id: 'pip', title: 'Dot goal', providers: ['dot'], lastActivityAt: recent })]
    render(<BoardOf goals={dotGoals} onOpen={vi.fn()} outside={withDot} now={NOW} />)
    const hosts = within(screen.getByRole('group', { name: 'Filter by host' })).getAllByRole('button')
    expect(hosts.map((b) => b.getAttribute('aria-label'))).toEqual(['Anthropic only', 'OpenAI only', 'Google only'])
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(['Pip', 'Dot goal', 'Codex session'].every(shown)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    expect(shown('Pip') || shown('Dot goal')).toBe(false)
  })

  it('a host the filter no longer offers (the dot, stored by a build that had it) starts unfiltered', () => {
    localStorage.setItem('orbit.board.host', 'dot')
    show()
    expect(titles()).toHaveLength(6)
    expect(within(screen.getByRole('group', { name: 'Filter by host' })).getAllByRole('button').every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true)
  })
})

describe('matchesHost', () => {
  it('every host with no filter; a host its own work; OpenAI the dot too', () => {
    expect(matchesHost(null, 'dot')).toBe(true)
    expect(matchesHost('claude', 'claude')).toBe(true)
    expect(matchesHost('claude', 'codex')).toBe(false)
    expect(matchesHost('codex', 'dot')).toBe(true)
    expect(matchesHost('claude', 'dot')).toBe(false)
    expect(matchesHost('gemini', 'dot')).toBe(false)
  })
})

describe('Board folds Previous work away', () => {
  const previous = () => screen.getByRole('region', { name: 'Previous work' })
  // The shell holds the fold (usePreviousFold) and hands it to the board; this stands in for the shell.
  function Folding({ settings }: { settings: ReturnType<typeof memorySettings> }) {
    return <BoardOf goals={goals} onOpen={vi.fn()} fold={usePreviousFold(settings)} />
  }

  it('a board without a fold has no collapse control', () => {
    render(<BoardOf goals={goals} onOpen={vi.fn()} />)
    expect(within(previous()).queryByRole('button', { name: 'Collapse Previous work' })).not.toBeInTheDocument()
  })

  it('starts expanded, and its head collapses it to a strip that keeps the region, icon, label and count', async () => {
    const settings = memorySettings()
    render(<Folding settings={settings} />)
    await waitFor(() => expect(settings.get).toHaveBeenCalledWith('ui.board.previousCollapsed'))
    const collapse = within(previous()).getByRole('button', { name: 'Collapse Previous work' })
    expect(collapse).toHaveAttribute('aria-expanded', 'true')
    fireEvent.mouseEnter(collapse.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Collapse Previous work')
    expect(within(previous()).getByRole('button', { name: 'Open Pricing archive' })).toBeInTheDocument()

    fireEvent.click(collapse)
    expect(within(previous()).queryByRole('button', { name: 'Open Pricing archive' })).not.toBeInTheDocument()
    const strip = within(previous()).getByRole('button', { name: 'Expand Previous work' })
    expect(strip).toHaveAttribute('aria-expanded', 'false')
    expect(strip).toHaveTextContent('Previous work')
    expect(strip).toHaveTextContent('2')
    expect(strip.querySelector('svg')).not.toBeNull()
    // A real button in the tab order, not a click-only div.
    expect(strip.tagName).toBe('BUTTON')
    expect(strip).not.toHaveAttribute('tabindex', '-1')
    expect(settings.set).toHaveBeenCalledWith('ui.board.previousCollapsed', '1')
    // The other columns are untouched.
    expect(within(screen.getByRole('region', { name: 'Working' })).getByText('Data migration')).toBeInTheDocument()
  })

  it('clicking the strip expands the column again and remembers that', async () => {
    const settings = memorySettings({ 'ui.board.previousCollapsed': '1' })
    render(<Folding settings={settings} />)
    const strip = await waitFor(() => within(previous()).getByRole('button', { name: 'Expand Previous work' }))
    fireEvent.click(strip)
    expect(within(previous()).getByRole('button', { name: 'Collapse Previous work' })).toHaveAttribute('aria-expanded', 'true')
    expect(within(previous()).getByRole('button', { name: 'Open Pricing archive' })).toBeInTheDocument()
    expect(settings.set).toHaveBeenCalledWith('ui.board.previousCollapsed', '0')
  })

  it('the fold holds while a goal is open and the board comes back', async () => {
    const bridge = createFixtureBridge({ goals: [goal({ id: 'a', title: 'Vendor contract' }), ...goals.slice(2)], settings: { 'ui.selected': 'board' } })
    render(<App bridge={bridge} />)
    fireEvent.click(await within(await screen.findByRole('region', { name: 'Previous work' })).findByRole('button', { name: 'Collapse Previous work' }))
    fireEvent.click(screen.getByRole('button', { name: /Open Vendor contract/ }))
    await screen.findByRole('heading', { name: 'Vendor contract' })
    const get = vi.spyOn(bridge.settings, 'get')
    fireEvent.click(screen.getByText('Home'))
    // Folded on the first frame back, with no fresh read.
    expect(within(await screen.findByRole('region', { name: 'Previous work' })).getByRole('button', { name: 'Expand Previous work' })).toBeInTheDocument()
    expect(get).not.toHaveBeenCalledWith('ui.board.previousCollapsed')
  })

  it('a collapse survives a restart: the app reopens the board with Previous work folded', async () => {
    const bridge = createFixtureBridge({ goals, settings: { 'ui.selected': 'board' } })
    const first = render(<App bridge={bridge} />)
    fireEvent.click(await within(await screen.findByRole('region', { name: 'Previous work' })).findByRole('button', { name: 'Collapse Previous work' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.board.previousCollapsed')).toBe('1'))
    first.unmount()

    render(<App bridge={bridge} />)
    expect(await within(await screen.findByRole('region', { name: 'Previous work' })).findByRole('button', { name: 'Expand Previous work' })).toBeInTheDocument()
  })

  it('the keyboard follows the fold: the strip takes focus on collapse, the collapse button on expand, and the strip names its count', async () => {
    const settings = memorySettings()
    render(<Folding settings={settings} />)
    await waitFor(() => expect(settings.get).toHaveBeenCalled())
    fireEvent.click(within(previous()).getByRole('button', { name: 'Collapse Previous work' }))
    const strip = within(previous()).getByRole('button', { name: 'Expand Previous work' })
    expect(strip).toHaveFocus()
    expect(strip).toHaveAccessibleDescription('2')
    fireEvent.click(strip)
    expect(within(previous()).getByRole('button', { name: 'Collapse Previous work' })).toHaveFocus()
  })

  it('a fold picked before the stored setting arrives is kept', async () => {
    let answer: (v: string | null) => void = () => {}
    const settings = memorySettings()
    settings.get.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    render(<Folding settings={settings} />)
    fireEvent.click(within(previous()).getByRole('button', { name: 'Collapse Previous work' }))
    answer(null)
    await new Promise((r) => setTimeout(r, 0))
    expect(within(previous()).getByRole('button', { name: 'Expand Previous work' })).toBeInTheDocument()
  })

  it('a failed save puts the column back as it was and says so', async () => {
    const settings = memorySettings()
    settings.set.mockRejectedValueOnce(new Error('disk full'))
    render(<Folding settings={settings} />)
    await waitFor(() => expect(settings.get).toHaveBeenCalled())
    fireEvent.click(within(previous()).getByRole('button', { name: 'Collapse Previous work' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full')
    expect(within(previous()).getByRole('button', { name: 'Collapse Previous work' })).toBeInTheDocument()
  })
})

describe('Board card tools: pin and group', () => {
  afterEach(() => vi.useRealTimers())
  const NOW = Date.parse('2026-12-01T12:00:00Z')
  const at = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString()
  const session = (id: string, title: string, over: Partial<OutsideRow> = {}): OutsideRow =>
    outsideRow({ id, title, folder: '~/work/vale', lastActivityAt: at(2), recordActivityAt: at(2), seenAt: at(0), cardKey: `claude:${id}`, ...over })
  const ops: BoardLayout = { groups: [{ id: 'g', label: 'Ops' }], groupOf: { 'claude:a': 'g', 'claude:b': 'g' }, pinned: [] }
  /** A drag's data, as the browser keeps it: the types set on dragstart are listed to every target after. */
  const dt = (types: string[] = []) => ({ types, setData: vi.fn((type: string) => void types.push(type)), effectAllowed: '', dropEffect: '' })
  const col = (name: string) => screen.getByRole('region', { name })
  /** Drags `from` and drops it on `to`, as the pointer would. */
  const dragOnto = (from: HTMLElement, to: HTMLElement) => {
    const dataTransfer = dt()
    fireEvent.dragStart(from, { dataTransfer })
    fireEvent.dragOver(to, { dataTransfer })
    fireEvent.drop(to, { dataTransfer })
    fireEvent.dragEnd(from, { dataTransfer })
  }
  const actions = () => ({
    board: {
      group: vi.fn(async (_keys: string[], label: string): Promise<BoardGroup> => ({ id: 'g2', label })),
      join: vi.fn(async () => {}),
      leave: vi.fn(async () => {}),
      rename: vi.fn(async () => {}),
      ungroup: vi.fn(async () => {}),
      pin: vi.fn(async () => {}),
    },
    onViewSession: vi.fn(),
  })

  it('a pinned card sits first in its column, its pin lit, newest first among the rest', () => {
    const rows = [session('new', 'Newest ask', { recordActivityAt: at(1) }), session('mid', 'Middle ask', { recordActivityAt: at(5) }), session('old', 'Pinned ask', { recordActivityAt: at(60) })]
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={rows} layout={{ ...EMPTY_LAYOUT, pinned: ['claude:old'] }} />)
    const cards = within(col('Recent · Idle')).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))
    expect(cards).toEqual(['Pinned ask', 'Newest ask', 'Middle ask'])
    expect(screen.getByRole('button', { name: 'Unpin Pinned ask' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Pin Newest ask' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('the pin calls pin with the card key: a goal, a session, and a pinned group to unpin', async () => {
    const a = actions()
    render(
      <BoardOf
        goals={[goal({ id: 'x', title: 'Vendor contract', lastActivityAt: at(3) })]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma')]}
        layout={{ ...ops, pinned: ['group:g'] }}
        {...a}
      />,
    )
    const pin = screen.getByRole('button', { name: 'Pin Vendor contract' })
    fireEvent.mouseEnter(pin.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Pin to top')
    fireEvent.click(pin)
    await waitFor(() => expect(a.board.pin).toHaveBeenCalledWith('goal:x', true))
    fireEvent.click(screen.getByRole('button', { name: 'Pin Gamma' }))
    await waitFor(() => expect(a.board.pin).toHaveBeenCalledWith('claude:c', true))
    fireEvent.click(screen.getByRole('button', { name: 'Unpin Ops' }))
    await waitFor(() => expect(a.board.pin).toHaveBeenCalledWith('group:g', false))
    // Members carry no pin: the group's covers them.
    expect(screen.queryByRole('button', { name: /^(Un)?[pP]in (Alpha|Beta)$/ })).not.toBeInTheDocument()
  })

  it('a group card shows its label, members and count in its most pressing member\'s column, rows folding away', () => {
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[session('a', 'Alpha', { lastTurn: 'in_progress' }), session('b', 'Beta'), session('c', 'Gamma')]}
        layout={ops}
      />,
    )
    const card = within(col('Working')).getByRole('listitem', { name: 'Ops' })
    expect(within(card).getByRole('button', { name: 'Rename Ops' })).toHaveTextContent('Ops')
    const members = within(card).getByRole('list', { name: 'Sessions in Ops' })
    expect(within(members).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Alpha', 'Beta'])
    // Its members have no cards of their own; Gamma is on its own.
    expect(within(col('Recent · Idle')).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Gamma'])
    const toggle = within(card).getByRole('button', { name: '2 sessions' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle)
    expect(within(card).queryByRole('list', { name: 'Sessions in Ops' })).not.toBeInTheDocument()
    for (const b of within(card).getAllByRole('button')) expect(b.querySelector('button')).toBeNull()
  })

  it('dropping a session on another groups the two under their shared folder, and the new label opens to type over', async () => {
    const a = actions()
    const rows = [session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma', { folder: '~/work/other' })]
    const { rerender } = render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={rows} {...a} />)
    dragOnto(screen.getByRole('listitem', { name: 'Alpha' }), screen.getByRole('listitem', { name: 'Beta' }))
    await waitFor(() => expect(a.board.group).toHaveBeenCalledWith(['claude:a', 'claude:b'], 'vale'))
    // The group arrives with the layout's broadcast; its label field is open and focused.
    rerender(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={rows} layout={{ groups: [{ id: 'g2', label: 'vale' }], groupOf: { 'claude:a': 'g2', 'claude:b': 'g2' }, pinned: [] }} {...a} />)
    const field = await screen.findByRole('textbox', { name: 'Group name' })
    expect(field).toHaveValue('vale')
    expect(field).toHaveFocus()
    // Typed over, then Escape: the default stays.
    fireEvent.change(field, { target: { value: 'Something else' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Group name' })).not.toBeInTheDocument()
    expect(a.board.rename).not.toHaveBeenCalled()
    // Sessions in different folders make a "New group".
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), screen.getByRole('listitem', { name: 'vale' }))
    await waitFor(() => expect(a.board.join).toHaveBeenCalledWith('claude:c', 'g2'))
    cleanup()
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={rows} {...a} />)
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), screen.getByRole('listitem', { name: 'Alpha' }))
    await waitFor(() => expect(a.board.group).toHaveBeenLastCalledWith(['claude:c', 'claude:a'], 'New group'))
  })

  it('a session held over another lights it as the drop target; never itself', () => {
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} />)
    const alpha = screen.getByRole('listitem', { name: 'Alpha' })
    const beta = screen.getByRole('listitem', { name: 'Beta' })
    const dataTransfer = dt()
    fireEvent.dragStart(alpha, { dataTransfer })
    fireEvent.dragOver(alpha, { dataTransfer })
    expect(alpha.className).not.toMatch(/dropTarget/)
    fireEvent.dragOver(beta, { dataTransfer })
    expect(beta.className).toMatch(/dropTarget/)
    fireEvent.dragEnd(alpha, { dataTransfer })
    expect(beta.className).not.toMatch(/dropTarget/)
  })

  it('a member dropped on a column\'s empty space leaves its group; on its own group or itself, nothing happens', async () => {
    const a = actions()
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma')]} layout={ops} {...a} />)
    const card = screen.getByRole('listitem', { name: 'Ops' })
    const alpha = within(card).getByRole('listitem', { name: 'Alpha' })
    dragOnto(memberRow(alpha), card)
    dragOnto(memberRow(alpha), alpha)
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), screen.getByRole('listitem', { name: 'Gamma' }))
    // A free session dropped on empty space has no group to leave.
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), col('Working').querySelector('ul')!)
    expect(a.board.leave).not.toHaveBeenCalled()
    expect(a.board.join).not.toHaveBeenCalled()
    expect(a.board.group).not.toHaveBeenCalled()
    dragOnto(memberRow(alpha), col('Working').querySelector('ul')!)
    await waitFor(() => expect(a.board.leave).toHaveBeenCalledWith('claude:a'))
    // A member dropped on a session outside its group moves it into a new group with that session.
    dragOnto(memberRow(within(card).getByRole('listitem', { name: 'Beta' })), screen.getByRole('listitem', { name: 'Gamma' }))
    await waitFor(() => expect(a.board.group).toHaveBeenCalledWith(['claude:b', 'claude:c'], 'vale'))
  })

  it("a working group times its working member's turn in place of its age; the member's row times it too", () => {
    clockAt(NOW)
    const step = { tool: { name: 'Bash', summary: 'pnpm test' }, text: null, startedAt: new Date(NOW - 75_000).toISOString() }
    const { rerender } = render(
      <BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha', { lastTurn: 'in_progress', step }), session('b', 'Beta')]} layout={ops} {...actions()} />,
    )
    const group = screen.getByRole('listitem', { name: 'Ops' })
    // The group's line and Alpha's row each time it; Beta's row keeps its age.
    expect(within(group).getAllByText('Working 1m 15s')).toHaveLength(2)
    expect(group).toHaveTextContent('Working 1m 15s, Bash pnpm test')
    expect(within(group).getByRole('listitem', { name: 'Beta' })).toHaveTextContent('2m ago')
    // Once the turn ends, the group goes back to its age.
    rerender(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha', { step }), session('b', 'Beta')]} layout={ops} {...actions()} />)
    expect(screen.getByRole('listitem', { name: 'Ops' })).not.toHaveTextContent('Working')
  })

  it("a group member working only through a side session times that session's turn, not its own stale one", () => {
    clockAt(NOW)
    const begun = (secsAgo: number) => new Date(NOW - secsAgo * 1000).toISOString()
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session('a', 'Alpha', { lastTurn: 'in_progress', recordActivityAt: at(45), step: { tool: { name: 'Read', summary: 'a.ts' }, text: null, startedAt: begun(50 * 60) } }),
          session('k', 'Alpha side', { parentId: 'a', lastTurn: 'in_progress', step: { tool: { name: 'Grep', summary: 'foldPrevious' }, text: null, startedAt: begun(9) } }),
          session('b', 'Beta'),
        ]}
        layout={ops}
        {...actions()}
      />,
    )
    const group = screen.getByRole('listitem', { name: 'Ops' })
    expect(group).not.toHaveTextContent('Read a.ts')
    // The group's line times the side session's turn; Alpha's own row, stale itself, keeps its family's age.
    expect(within(group).getAllByText('Working 9s')).toHaveLength(1)
    expect(within(group).getByRole('listitem', { name: 'Alpha' })).toHaveTextContent('Alpha+12m ago')
  })

  it('a failed drop says why over the columns', async () => {
    const a = actions()
    a.board.join.mockRejectedValueOnce(new Error('Placeholder failure'))
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma')]} layout={ops} {...a} />)
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), screen.getByRole('listitem', { name: 'Ops' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Placeholder failure')
  })

  it('a member dropped on another group\'s card joins that group', async () => {
    const a = actions()
    const two: BoardLayout = { groups: [{ id: 'g', label: 'Ops' }, { id: 'h', label: 'Docs' }], groupOf: { 'claude:a': 'g', 'claude:b': 'g', 'claude:c': 'h', 'claude:d': 'h' }, pinned: [] }
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={['a', 'b', 'c', 'd'].map((id) => session(id, id.toUpperCase()))} layout={two} {...a} />)
    dragOnto(memberRow(within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('listitem', { name: 'A' })), screen.getByRole('listitem', { name: 'Docs' }))
    await waitFor(() => expect(a.board.join).toHaveBeenCalledWith('claude:a', 'h'))
    expect(a.board.leave).not.toHaveBeenCalled()
    expect(a.board.group).not.toHaveBeenCalled()
  })

  it('a session or a member dropped on a goal card does nothing', async () => {
    const a = actions()
    render(
      <BoardOf
        goals={[goal({ id: 'x', title: 'Vendor contract', lastActivityAt: at(3) })]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma')]}
        layout={ops}
        {...a}
      />,
    )
    const goalCard = screen.getByRole('button', { name: 'Open Vendor contract' }).closest('li')!
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), goalCard)
    dragOnto(within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('listitem', { name: 'Alpha' }), goalCard)
    // A drop that was going to act would have run by now.
    await new Promise((r) => setTimeout(r, 0))
    expect(goalCard.className).not.toMatch(/dropTarget/)
    expect(a.board.group).not.toHaveBeenCalled()
    expect(a.board.join).not.toHaveBeenCalled()
    expect(a.board.leave).not.toHaveBeenCalled()
  })

  describe('a working column keeps its order as its sessions make tool calls', () => {
    const working = (id: string, title: string, minsAgo: number, over: Partial<OutsideRow> = {}) =>
      session(id, title, { lastTurn: 'in_progress', recordActivityAt: at(minsAgo), lastActivityAt: at(minsAgo), ...over })
    const titles = () => within(col('Working')).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))
    const board = (outside: OutsideRow[], order?: BoardOrder) => <BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={outside} order={order} />
    // Alpha has the newest activity, then Beta, then Gamma; a tool call makes a session's activity newest.
    const start = [working('a', 'Alpha', 1), working('b', 'Beta', 2), working('c', 'Gamma', 3)]
    const gammaCalled = [working('a', 'Alpha', 1), working('b', 'Beta', 2), working('c', 'Gamma', 0)]

    it('until a card changes column, when it comes back at the top', () => {
      const { rerender } = render(board(start))
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma'])
      // Gamma, then Beta, make a tool call: newest activity alone would reorder the column each time.
      rerender(board(gammaCalled))
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma'])
      rerender(board([working('a', 'Alpha', 1), working('b', 'Beta', 0), working('c', 'Gamma', 0)]))
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma'])
      // Alpha finishes and goes idle, then starts again: it moved column, so it comes back at the top.
      rerender(board([session('a', 'Alpha'), working('b', 'Beta', 0), working('c', 'Gamma', 0)]))
      expect(titles()).toEqual(['Beta', 'Gamma'])
      rerender(board([working('a', 'Alpha', 5), working('b', 'Beta', 0), working('c', 'Gamma', 0)]))
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma'])
    })

    it('inside a group card too, until a member changes column', () => {
      const ops: BoardLayout = { groups: [{ id: 'g', label: 'Ops' }], groupOf: { 'claude:a': 'g', 'claude:b': 'g', 'claude:c': 'g' }, pinned: [] }
      const rows = () =>
        within(screen.getByRole('list', { name: 'Sessions in Ops' }))
          .getAllByRole('listitem')
          .map((li) => li.getAttribute('aria-label'))
      const grouped = (outside: OutsideRow[]) => <BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={outside} layout={ops} />
      const { rerender } = render(grouped(start))
      expect(rows()).toEqual(['Alpha', 'Beta', 'Gamma'])
      // Gamma makes a tool call: newest activity alone would put it first.
      rerender(grouped(gammaCalled))
      expect(rows()).toEqual(['Alpha', 'Beta', 'Gamma'])
      // Beta finishes and goes idle: it changed column, so it moves to the top.
      rerender(grouped([working('a', 'Alpha', 1), session('b', 'Beta'), working('c', 'Gamma', 0)]))
      expect(rows()).toEqual(['Beta', 'Alpha', 'Gamma'])
    })

    it("on a session card's side sessions too", () => {
      const family = (cAgo: number) => [
        working('p', 'Parent', 5),
        working('c1', 'One', 1, { parentId: 'p' }),
        working('c2', 'Two', 2, { parentId: 'p' }),
        working('c3', 'Three', cAgo, { parentId: 'p' }),
      ]
      const sides = () =>
        within(screen.getByRole('list', { name: 'Side sessions' }))
          .getAllByRole('listitem')
          .map((li) => ['One', 'Two', 'Three'].find((t) => li.textContent?.includes(t)))
      const { rerender } = render(board(family(3)))
      fireEvent.click(within(col('Working')).getByRole('button', { name: '3 side sessions' }))
      expect(sides()).toEqual(['One', 'Two', 'Three'])
      // Three makes a tool call: newest activity alone would put it first.
      rerender(board(family(0)))
      expect(sides()).toEqual(['One', 'Two', 'Three'])
    })

    it('across a trip away from the board, with the order the shell keeps', () => {
      const order: BoardOrder = new Map()
      render(board(start, order))
      cleanup()
      // Chad opened a session (the board unmounted) while Gamma made a tool call.
      render(board(gammaCalled, order))
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma'])
    })

    it('across a host filter and back', () => {
      const delta = working('d', 'Delta', 4, { provider: 'codex', cardKey: 'codex:d' })
      const { rerender } = render(board([...start, delta]))
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta'])
      fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
      rerender(board([...gammaCalled, delta]))
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma'])
      fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta'])
    })
  })

  it('a card that changes column mid-drag leaves nothing behind for a later drag that is not a card', async () => {
    const a = actions()
    const rows = [session('a', 'Alpha'), session('b', 'Beta')]
    const { rerender } = render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={rows} {...a} />)
    const alpha = screen.getByRole('listitem', { name: 'Alpha' })
    fireEvent.dragStart(alpha, { dataTransfer: dt() })
    // Alpha starts working mid-drag: its card remounts in Working, and its own dragend fires on the old, detached node.
    rerender(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha', { lastTurn: 'in_progress' }), rows[1]!]} {...a} />)
    expect(within(col('Working')).getByRole('listitem', { name: 'Alpha' })).not.toBe(alpha)
    fireEvent.dragEnd(alpha, { dataTransfer: dt() })
    // A file from Finder is then dropped on Beta.
    const file = dt(['Files'])
    const beta = screen.getByRole('listitem', { name: 'Beta' })
    fireEvent.dragOver(beta, { dataTransfer: file })
    expect(beta.className).not.toMatch(/dropTarget/)
    fireEvent.drop(beta, { dataTransfer: file })
    await new Promise((r) => setTimeout(r, 0))
    expect(a.board.group).not.toHaveBeenCalled()
  })

  it('a drop acts on the dragged card when React commits between native listeners, as the browser does', async () => {
    const a = actions()
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} {...a} />)
    const alpha = screen.getByRole('listitem', { name: 'Alpha' })
    const beta = screen.getByRole('listitem', { name: 'Beta' })
    const dataTransfer = dt()
    fireEvent.dragStart(alpha, { dataTransfer })
    // The browser runs its microtasks after each native listener, and React commits its pending work there; a window
    // listener ahead of React's stands in for that checkpoint.
    const commit = () => flushSync(() => {})
    window.addEventListener('drop', commit, true)
    try {
      fireEvent.dragOver(beta, { dataTransfer })
      fireEvent.drop(beta, { dataTransfer })
      fireEvent.dragEnd(alpha, { dataTransfer })
    } finally {
      window.removeEventListener('drop', commit, true)
    }
    await waitFor(() => expect(a.board.group).toHaveBeenCalledWith(['claude:a', 'claude:b'], 'vale'))
  })

  it('a drag that ends anywhere in the window lets go of the card', async () => {
    const a = actions()
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} {...a} />)
    const dataTransfer = dt()
    fireEvent.dragStart(screen.getByRole('listitem', { name: 'Alpha' }), { dataTransfer })
    const beta = screen.getByRole('listitem', { name: 'Beta' })
    fireEvent.dragOver(beta, { dataTransfer })
    expect(beta.className).toMatch(/dropTarget/)
    // The drag ends off any card (Alpha's own onDragEnd never runs): the lit target goes out.
    fireEvent.dragEnd(document.body, { dataTransfer })
    expect(beta.className).not.toMatch(/dropTarget/)
    // The card is let go too: the same card data held over Beta lights nothing, and dropped there does nothing.
    fireEvent.dragOver(beta, { dataTransfer })
    expect(beta.className).not.toMatch(/dropTarget/)
    fireEvent.drop(beta, { dataTransfer })
    // A file from Finder dropped on Beta does nothing either.
    const file = dt(['Files'])
    fireEvent.dragOver(beta, { dataTransfer: file })
    fireEvent.drop(beta, { dataTransfer: file })
    await new Promise((r) => setTimeout(r, 0))
    expect(beta.className).not.toMatch(/dropTarget/)
    expect(a.board.group).not.toHaveBeenCalled()
  })

  it("a member's side sessions unfold under it; a side row's title opens its thread and its out-arrow its app", async () => {
    const a = actions()
    const onOpenOutside = vi.fn(async () => {})
    const rows = [session('a', 'Alpha'), session('b', 'Beta'), session('s', 'Alpha side', { parentId: 'a', opensIn: 'claude' })]
    const { rerender } = render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={rows} layout={ops} onOpenOutside={onOpenOutside} {...a} />)
    const alpha = within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('listitem', { name: 'Alpha' })
    expect(screen.queryByRole('listitem', { name: 'Alpha side' })).not.toBeInTheDocument()
    fireEvent.click(within(alpha).getByRole('button', { name: '+1 side session' }))
    const sides = within(alpha).getByRole('list', { name: 'Side sessions of Alpha' })
    fireEvent.click(within(sides).getByRole('button', { name: 'Open Alpha side' }))
    expect(a.onViewSession.mock.calls.map(([row]) => row.id)).toEqual(['s'])
    fireEvent.click(within(sides).getByRole('button', { name: 'Open Alpha side in Claude' }))
    await waitFor(() => expect(onOpenOutside).toHaveBeenCalledWith('s'))
    // Folding it again hides the rows.
    fireEvent.click(within(alpha).getByRole('button', { name: '+1 side session' }))
    expect(within(alpha).queryByRole('list', { name: 'Side sessions of Alpha' })).not.toBeInTheDocument()
    // Unfolded when its last side session leaves the board: no toggle and no empty list are left behind.
    fireEvent.click(within(alpha).getByRole('button', { name: '+1 side session' }))
    rerender(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={rows.slice(0, 2)} layout={ops} onOpenOutside={onOpenOutside} {...a} />)
    const after = within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('listitem', { name: 'Alpha' })
    expect(within(after).queryByRole('button', { name: /side session/ })).not.toBeInTheDocument()
    expect(within(after).queryByRole('list', { name: 'Side sessions of Alpha' })).not.toBeInTheDocument()
  })

  it('clicking the label renames the group; ungroup and remove from group call their actions', async () => {
    const a = actions()
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} layout={ops} {...a} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Ops' }))
    const field = screen.getByRole('textbox', { name: 'Group name' })
    expect(field).toHaveValue('Ops')
    fireEvent.change(field, { target: { value: '  Ops review  ' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(a.board.rename).toHaveBeenCalledWith('g', 'Ops review'))
    expect(a.board.rename).toHaveBeenCalledTimes(1)
    const ungroup = screen.getByRole('button', { name: 'Ungroup Ops' })
    fireEvent.mouseEnter(ungroup.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Ungroup')
    fireEvent.click(ungroup)
    await waitFor(() => expect(a.board.ungroup).toHaveBeenCalledWith('g'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove Beta from group' }))
    await waitFor(() => expect(a.board.leave).toHaveBeenCalledWith('claude:b'))
  })

  it('leaving the label field saves a changed label', async () => {
    const a = actions()
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} layout={ops} {...a} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Ops' }))
    const field = screen.getByRole('textbox', { name: 'Group name' })
    fireEvent.change(field, { target: { value: 'Ops weekly' } })
    fireEvent.blur(field)
    await waitFor(() => expect(a.board.rename).toHaveBeenCalledWith('g', 'Ops weekly'))
    expect(screen.queryByRole('textbox', { name: 'Group name' })).not.toBeInTheDocument()
  })

  it("a member's title opens its side session waiting on Chad", () => {
    const a = actions()
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[session('a', 'Alpha'), session('a1', 'Approve the plan', { parentId: 'a', needsYou: true }), session('b', 'Beta')]}
        layout={ops}
        {...a}
      />,
    )
    const alpha = within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('listitem', { name: 'Alpha' })
    fireEvent.click(within(alpha).getByRole('button', { name: 'Open Approve the plan' }))
    expect(a.onViewSession.mock.calls.map(([row]) => row.id)).toEqual(['a1'])
  })

  it('the host filter lists only a group\'s matching members, and hides a group with none', () => {
    const rows = [session('a', 'Alpha'), session('b', 'Beta', { provider: 'codex', opensIn: 'codex' }), session('c', 'Gamma', { provider: 'codex', opensIn: 'codex', cardKey: 'codex:c' })]
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={rows} layout={ops} />)
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    const members = within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('list', { name: 'Sessions in Ops' })
    expect(within(members).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Alpha'])
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(within(screen.getByRole('listitem', { name: 'Ops' })).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Beta'])
    cleanup()
    localStorage.clear()
    render(<BoardOf goals={[]} onOpen={vi.fn()} now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} layout={ops} />)
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(screen.queryByRole('listitem', { name: 'Ops' })).not.toBeInTheDocument()
    // Showing every host again brings the group back.
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(screen.getByRole('listitem', { name: 'Ops' })).toBeInTheDocument()
  })

  it('clicking work that needs Chad opens the session that needs him; a card with none waiting opens itself', () => {
    const a = actions()
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session('p', 'Build the feature'),
          session('w', 'Approve the schema', { parentId: 'p', needsYou: true }),
          session('solo', 'Solo ask'),
          session('a', 'Alpha'),
          session('b', 'Beta', { needsYou: true }),
        ]}
        layout={ops}
        {...a}
      />,
    )
    const card = screen.getByRole('listitem', { name: 'Build the feature' })
    // The card's title and its waiting line both open the side session that needs Chad, under names of their own.
    fireEvent.click(within(card).getByRole('button', { name: 'Open Approve the schema' }))
    fireEvent.click(within(card).getByRole('button', { name: 'Waiting on you in Approve the schema' }))
    fireEvent.click(within(screen.getByRole('listitem', { name: 'Solo ask' })).getByRole('button', { name: 'Open Solo ask' }))
    const group = within(col('Needs you')).getByRole('listitem', { name: 'Ops' })
    // The waiting line is the group's way in to the session that needs Chad.
    fireEvent.click(within(group).getByRole('button', { name: 'Waiting on you in Beta' }))
    expect(a.onViewSession.mock.calls.map(([row]) => row.id)).toEqual(['w', 'w', 'solo', 'b'])
  })
})

describe('Board card rename on the fixture bridge', () => {
  const TITLE = 'Pull the public pricing pages into a table'

  /** Opens the card's menu and picks Rename; returns the card and the field its title turned into. */
  const renameFrom = async () => {
    const card = await screen.findByRole('listitem', { name: TITLE })
    fireEvent.click(within(card).getByRole('button', { name: `Add ${TITLE} to a goal` }))
    // Rename follows the goals and New goal… in the card's menu.
    expect(within(card).getAllByRole('menuitem').map((o) => o.textContent).slice(-2)).toEqual(['New goal…', 'Rename'])
    fireEvent.click(within(card).getByRole('menuitem', { name: 'Rename' }))
    return { card, field: within(card).getByRole('textbox', { name: 'Session name' }) as HTMLInputElement }
  }

  it("the card menu's Rename opens its title as a field, selected; Enter renames the session and the card shows the name", async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const rename = vi.spyOn(bridge.sessions, 'rename')
    render(<App bridge={bridge} />)
    const { card, field } = await renameFrom()
    expect(within(card).queryByRole('menu')).toBeNull()
    expect(field.value).toBe(TITLE)
    expect(document.activeElement).toBe(field)
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, TITLE.length])
    // The card does not drag while its title is a field.
    expect(card).toHaveAttribute('draggable', 'false')
    expect(within(card).queryByRole('button', { name: `Open ${TITLE}` })).toBeNull()
    fireEvent.change(field, { target: { value: 'Competitor pricing table' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(rename).toHaveBeenCalledWith({ type: 'outside', id: 'o5' }, 'Competitor pricing table'))
    const renamed = await screen.findByRole('listitem', { name: 'Competitor pricing table' })
    expect(within(renamed).getByRole('button', { name: 'Open Competitor pricing table' })).toBeInTheDocument()
    expect(renamed).toHaveAttribute('draggable', 'true')
  })

  it('Escape, or an unchanged name, leaves the card as it was without renaming', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const rename = vi.spyOn(bridge.sessions, 'rename')
    render(<App bridge={bridge} />)
    let { card, field } = await renameFrom()
    fireEvent.change(field, { target: { value: 'Something else' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(within(card).getByRole('button', { name: `Open ${TITLE}` })).toBeInTheDocument()
    ;({ card, field } = await renameFrom())
    fireEvent.blur(field)
    expect(within(card).getByRole('button', { name: `Open ${TITLE}` })).toBeInTheDocument()
    expect(rename).not.toHaveBeenCalled()
  })

  it('a rename that fails says why on the card', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    vi.spyOn(bridge.sessions, 'rename').mockRejectedValueOnce(new Error('A session name is at most 200 characters'))
    render(<App bridge={bridge} />)
    const { card, field } = await renameFrom()
    fireEvent.change(field, { target: { value: 'New name' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(await within(card).findByRole('alert')).toHaveTextContent('A session name is at most 200 characters')
  })
})

describe('Board names why a Needs you card waits', () => {
  const NOW = Date.parse('2026-11-30T12:00:00Z')
  const at = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString()
  const session = (id: string, title: string, over: Partial<OutsideRow> = {}): OutsideRow =>
    outsideRow({ id, title, lastActivityAt: at(2), recordActivityAt: at(2), ...over })
  const CHIPS = ['Approval', 'Question', 'Asked in text']
  /** The reason chips a card shows, by their words. */
  const chips = (card: HTMLElement) => CHIPS.filter((text) => within(card).queryAllByText(text, { exact: true }).length > 0)
  const needsYou = () => within(screen.getByRole('region', { name: 'Needs you' }))

  it('each session card in Needs you carries its one reason; a card in another column, or with no known reason, none', () => {
    render(
      <BoardOf
        goals={[]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[
          session('ap', 'Approve the push', { needsYou: true, waitingReason: 'approval' }),
          session('qu', 'Pick a schema', { needsYou: true, waitingReason: 'question' }),
          session('tx', 'Which vendor next', { needsYou: true, waitingReason: 'text' }),
          // Claude desktop's own waiting flag: in Needs you, no reason to show.
          session('dk', 'Desktop says waiting', { needsYou: true }),
          // A reason left on a row that is not in Needs you (a day quiet) shows nowhere.
          session('old', 'Left a day', { needsYou: true, waitingReason: 'question', lastActivityAt: at(60 * 25), recordActivityAt: at(60 * 25) }),
          session('wk', 'Still working', { lastTurn: 'in_progress' }),
        ]}
      />,
    )
    expect(chips(needsYou().getByRole('listitem', { name: 'Approve the push' }))).toEqual(['Approval'])
    expect(chips(needsYou().getByRole('listitem', { name: 'Pick a schema' }))).toEqual(['Question'])
    expect(chips(needsYou().getByRole('listitem', { name: 'Which vendor next' }))).toEqual(['Asked in text'])
    expect(chips(needsYou().getByRole('listitem', { name: 'Desktop says waiting' }))).toEqual([])
    expect(chips(within(screen.getByRole('region', { name: 'Previous work' })).getByRole('listitem', { name: 'Left a day' }))).toEqual([])
    expect(chips(within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Still working' }))).toEqual([])
  })

  it("a goal card in Needs you shows its reason; a group card shows its waiting member's, through a side session too", () => {
    const layout: BoardLayout = { groups: [{ id: 'g', label: 'Ops' }], groupOf: { 'claude:a': 'g', 'claude:b': 'g' }, pinned: [] }
    render(
      <BoardOf
        goals={[
          goal({ id: 'v', title: 'Vendor contract', status: 'needs_you', waitingReason: 'question', summary: 'Draft review needs you' }),
          goal({ id: 'm', title: 'Data migration', status: 'working', summary: 'Backfill running' }),
        ]}
        onOpen={vi.fn()}
        now={NOW}
        outside={[session('a', 'Alpha'), session('a1', 'Approve the plan', { parentId: 'a', needsYou: true, waitingReason: 'approval' }), session('b', 'Beta')]}
        layout={layout}
      />,
    )
    expect(chips(needsYou().getByRole('button', { name: 'Open Vendor contract' }).closest('li')!)).toEqual(['Question'])
    expect(chips(screen.getByRole('button', { name: 'Open Data migration' }).closest('li')!)).toEqual([])
    const group = needsYou().getByRole('listitem', { name: 'Ops' })
    expect(group).toHaveTextContent('Waiting on you in Approve the plan')
    expect(chips(group)).toEqual(['Approval'])
  })

  it('the sample board shows a card for each reason in Needs you, and none elsewhere', async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    const column = await screen.findByRole('region', { name: 'Needs you' })
    const group = await within(column).findByRole('listitem', { name: 'Orbit UI' })
    expect(chips(group)).toEqual(['Asked in text'])
    expect(chips(within(column).getByRole('listitem', { name: 'Draft the pushback email on the renewal notice' }))).toEqual(['Question'])
    expect(within(column).getAllByText('Approval', { exact: true }).length).toBeGreaterThan(0)
    for (const name of ['Previous work', 'Recent · Idle', 'Working']) expect(chips(screen.getByRole('region', { name }))).toEqual([])
  })
})
