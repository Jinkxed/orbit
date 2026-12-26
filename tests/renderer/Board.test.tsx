import { Profiler } from 'react'
import orbitIcon from '../../build/AppIcon.icon/Assets/Vortex.svg'
import sample from '../../examples/session-shortcut/manifest.json'
import { createSessionExtensions } from '../../src/renderer/plugins/SessionExtensions'
import { pluginKey, type InstalledPlugin } from '../../src/shared/plugins/install'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { flushSync } from 'react-dom'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SHOW_LINKS } from '../../src/renderer/links/LinkActions'
import { trackPointerFocus } from '../../src/renderer/pointerFocus'
import { App } from '../../src/renderer/App'
import { SideVisits } from '../../src/renderer/board/sideVisits'
import { Board, usePreviousFold } from '../../src/renderer/board/Board'
import type { BoardOrder, BoardProps } from '../../src/renderer/board/Board'
import { matchesHost } from '../../src/renderer/board/HostFilter'
import * as startComposer from '../../src/renderer/composer/StartComposer'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { EMPTY_LAYOUT, pinnedOnBoard } from '../../src/shared/board'
import { sessionFamilies } from '../../src/shared/outside'
import type { BoardGroup, BoardLayout, OutsideRow, SessionStep } from '../../src/shared/types'
import * as signals from '../../src/renderer/state/signals'
import * as cost from '../../src/shared/cost'
import { broadcasts, dt, memorySettings, mockClipboard, outsideRow } from './helpers'
import { fakeJobs } from '../fakeJobs'

type BoardOfProps = Omit<BoardProps, 'families'> & { outside?: OutsideRow[] }

/** Pins the clock at `now` (Date and the timers a turn's time ticks on), so a card's running time reads exactly. */
function clockAt(now: number) {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(now)
}

/** The board as the shell feeds it: its rows folded into families, kept by the layout's pins. */
function BoardOf({ outside = [], ...props }: BoardOfProps) {
  return <Board {...props} families={sessionFamilies(outside, props.now ?? Date.now(), pinnedOnBoard(props.layout ?? EMPTY_LAYOUT))} />
}

function cardMenu(card: HTMLElement) {
  fireEvent.click(within(card).getByRole('button', { name: /^More actions for / }))
  return within(within(card).getByRole('menu'))
}

describe('Board', () => {
  it('shows the four columns in order, oldest work first', () => {
    render(<BoardOf />)
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(['Previous work', 'Recent · Idle', 'Working', 'Needs you'])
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
    outsideRow({ folder: '~/work/harbor', lastActivityAt: at(2), recordActivityAt: at(2), ...over })
  const outside = [
    session({ id: 'w', title: 'Harbor development', lastTurn: 'in_progress' }),
    session({ id: 'q', firstMessage: 'Quiet ask', lastTurn: 'in_progress', recordActivityAt: at(45) }),
    // Silent as long, but its Claude process runs: a long command, still working.
    session({ id: 'lc', firstMessage: 'Long command', lastTurn: 'in_progress', recordActivityAt: at(45), processRunning: true }),
    session({ id: 'r', provider: 'codex', firstMessage: 'Finished ask', folder: '~/work/contracts' }),
    session({ id: 'o', firstMessage: 'Old ask', lastActivityAt: at(60 * 30), recordActivityAt: at(60 * 30) }),
    session({ id: 'x', firstMessage: 'Ancient ask', lastActivityAt: at(60 * 24 * 31), recordActivityAt: at(60 * 24 * 31) }),
    session({ id: 's', firstMessage: 'Seen ask', seenAt: at(1) }),
  ]
  const setup = (over: Partial<BoardOfProps> = {}) => {
    const props = {
      onSetRowDone: vi.fn(async () => {}),
      onRenameRow: vi.fn(async () => {}),
      ...over,
    }
    render(<BoardOf outside={outside} now={NOW} {...props} />)
    const col = (name: string) => within(screen.getByRole('region', { name }))
    return { ...props, col }
  }

  it('reuses an unchanged card across live updates but dispatches to the current actions and ages its label', () => {
    const quiet = session({ id: 'quiet', title: 'Quiet' })
    const live = session({ id: 'live', title: 'Live' })
    const first = vi.fn(), current = vi.fn()
    const { rerender } = render(<BoardOf outside={[quiet, live]} now={NOW} onViewSession={first} />)
    const costs = vi.spyOn(cost, 'costLines')
    try {
      const updated = { ...live, title: 'New title' }
      rerender(<BoardOf outside={[quiet, updated]} now={NOW + 100} onViewSession={current} />)
      expect(costs).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: 'Open New title' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Open Quiet' }))
      expect(first).not.toHaveBeenCalled()
      expect(current).toHaveBeenCalledWith(quiet)
      const card = screen.getByRole('listitem', { name: 'Quiet' })
      expect(card).toHaveTextContent('2m ago')
      rerender(<BoardOf outside={[quiet, updated]} now={NOW + 60_000} onRenameRow={vi.fn()} />)
      expect(card).toHaveTextContent('3m ago')
      expect(cardMenu(card).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    } finally {
      costs.mockRestore()
    }
  })

  it('moves an active child without redrawing the visited sibling or losing its highlight', () => {
    const parent = session({ id: 'p', title: 'Parent' })
    const visited = session({ id: 'v', title: 'Visited', parentId: 'p' })
    const other = session({ id: 'o', title: 'Other', parentId: 'p', recordActivityAt: at(5) })
    const labels = vi.fn((_row: OutsideRow) => null)
    const sideVisits = new SideVisits()
    sideVisits.record(visited.id, visited.cardKey)
    const props = {
      now: NOW,
      sideVisits,
      sessionExtensions: { menuKey: 'test', items: () => [], labels },
    }
    const { rerender } = render(<BoardOf {...props} outside={[parent, visited, other]} />)
    const rows = () => within(screen.getByRole('list', { name: 'Side sessions' })).getAllByRole('listitem')
    expect(rows()[0]).toHaveTextContent('Last visited side session')
    const current = vi.fn()
    labels.mockClear()
    rerender(<BoardOf {...props} outside={[parent, visited, { ...other, recordActivityAt: at(0) }]} onViewSession={current} />)
    expect(labels.mock.calls.map(([row]) => row.id)).toEqual(['p', 'o'])
    expect(rows()[0]).toHaveTextContent('Other')
    expect(rows()[1]).toHaveTextContent('Last visited side session')
    fireEvent.click(within(rows()[1]!).getByRole('button', { name: 'Open Visited' }))
    expect(current).toHaveBeenCalledExactlyOnceWith(visited)
  })

  it('keeps a manual fold with its visit when a newer child joins the board late', () => {
    const parent = session({ id: 'p', title: 'Parent' })
    const first = session({ id: 'a', title: 'First', parentId: 'p' })
    const next = session({ id: 'b', title: 'Next', parentId: 'p' })
    const sideVisits = new SideVisits()
    sideVisits.record(first.id)
    const board = (outside: OutsideRow[]) => <BoardOf now={NOW} outside={outside} sideVisits={sideVisits} />
    render(board([parent, first]))
    fireEvent.click(screen.getByRole('button', { name: '1 side session' }))
    cleanup()
    sideVisits.record(next.id)
    const { rerender } = render(board([parent, first]))
    expect(screen.queryByRole('list', { name: 'Side sessions' })).toBeNull()
    rerender(board([parent, first, next]))
    expect(screen.getByText(/Last visited side session/).closest('li')).toHaveTextContent('Next')
  })

  it('does not highlight an older sibling after the last visited child leaves its family', () => {
    const parent = session({ id: 'p' })
    const first = session({ id: 'a', title: 'First', parentId: 'p' })
    const next = session({ id: 'b', title: 'Next', parentId: 'p' })
    const sideVisits = new SideVisits()
    for (const child of [first, next]) sideVisits.record(child.id, child.cardKey, parent.cardKey)
    const board = (outside: OutsideRow[]) => <BoardOf now={NOW} outside={outside} sideVisits={sideVisits} />
    const { rerender } = render(board([parent, first, next]))
    expect(screen.getByText(/Last visited side session/).closest('li')).toHaveTextContent('Next')
    rerender(board([parent, first]))
    expect(screen.getByRole('button', { name: '1 side session' })).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: '1 side session' }))
    expect(screen.queryByText(/Last visited side session/)).toBeNull()
    // The explicit filter outlives the highlight and a move to a different column.
    const working = { ...first, lastTurn: 'in_progress' as const }
    rerender(board([parent, working]))
    fireEvent.click(screen.getByRole('button', { name: '1 side session working' }))
    rerender(board([{ ...parent, needsYou: true }, working]))
    expect(screen.getByRole('button', { name: '1 side session working' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('list', { name: 'Side sessions' })).toHaveTextContent('First')
    expect(screen.queryByText(/Last visited side session/)).toBeNull()
  })

  it('closes an empty manual filter across column moves and honors a new visit to a finished child', () => {
    const parent = session({ id: 'p', title: 'Parent' })
    const child = session({ id: 'c', title: 'Check', parentId: 'p', lastTurn: 'in_progress' })
    const sideVisits = new SideVisits()
    sideVisits.record(child.id, child.cardKey)
    const board = (row: OutsideRow) => <BoardOf now={NOW} outside={[parent, row]} sideVisits={sideVisits} />
    const { rerender } = render(board(child))
    fireEvent.click(screen.getByRole('button', { name: '1 side session working' }))
    const finished = { ...child, lastTurn: 'completed' as const, markedDoneAt: at(0) }
    rerender(board(finished))
    expect(screen.getByRole('button', { name: '1 side session' })).toHaveAttribute('aria-expanded', 'false')
    cleanup()
    render(board(finished))
    expect(screen.queryByRole('list', { name: 'Side sessions' })).toBeNull()
    cleanup()
    sideVisits.record(child.id, child.cardKey)
    render(board({ ...finished, kind: 'run', id: 'continued' }))
    expect(screen.getByRole('list', { name: 'Side sessions' })).toHaveTextContent('Last visited side session')
  })

  it('updates a side age independently of its parent and shows changes to a job name', () => {
    const parent = session({ id: 'top', title: 'Top', recordActivityAt: at(0) })
    const child = session({ id: 'side', parentId: parent.id, recordActivityAt: at(2) })
    const job = session({ id: 'job', jobs: [{ ...fakeJobs(1)[0]!, name: 'Build' }] })
    const { rerender } = render(<BoardOf outside={[parent, child, job]} now={NOW - 100} />)
    fireEvent.click(screen.getByLabelText('1 side session'))
    const list = screen.getByRole('list', { name: 'Side sessions' })
    expect(list).toHaveTextContent('1m ago')
    const renamed = { ...job, jobs: [{ ...job.jobs![0]!, name: 'Compile' }] }
    rerender(<BoardOf outside={[parent, child, renamed]} now={NOW} />)
    expect(list).toHaveTextContent('2m ago')
    expect(screen.getByTitle(/Working in background: .*Compile/)).toBeInTheDocument()
  })

  it("the dot's card reads as Chad's own: first in Recent however old, OpenAI's mark, New while its answers wait, no Pin, Done or drag", () => {
    const codex = render(<BoardOf outside={[session({ id: 'cx', provider: 'codex', title: 'Codex work' })]} now={NOW} />)
    const openAiMark = codex.container.querySelector('[data-host="codex"] path')!.getAttribute('d')
    cleanup()
    const mira = (over: Partial<OutsideRow> = {}) =>
      session({ id: 'room', provider: 'dot', title: 'Mira', folder: null, opensIn: null, lastActivityAt: at(60 * 24 * 40), recordActivityAt: at(60 * 24 * 40), ...over })
    const onRenameRow = vi.fn(async () => {})
    const layout = { ...EMPTY_LAYOUT, pinned: [outside[5]!.cardKey, outside[3]!.cardKey] }
    const { col } = setup({ outside: [...outside, mira()], layout, onRenameRow })
    const cards = col('Recent · Idle').getAllByRole('listitem').filter((li) => li.parentElement?.getAttribute('aria-label') !== 'Side sessions')
    // Forty days quiet and Pinned cards beside it, it is still on the board, first in Recent.
    expect(cards[0]).toHaveAccessibleName('Mira')
    const card = cards[0]!
    expect(card.className).toMatch(/assistant/)
    expect(card).not.toHaveAttribute('draggable', 'true')
    expect(card.querySelector('[data-host="dot"] path')!.getAttribute('d')).toBe(openAiMark)
    // "New" sits at the right, before the actions, outside the title's button.
    const tag = within(card).getByText('New').closest<HTMLElement>('[data-color]')!
    expect(tag.nextElementSibling).toContainElement(within(card).getByRole('button', { name: 'More actions for Mira' }))
    expect(within(card).getByRole('button', { name: 'Open Mira' })).not.toContainElement(tag)
    expect(within(card).queryByRole('button', { name: /^(Pin|Unpin) Mira/ })).not.toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: 'Mark Mira done' })).not.toBeInTheDocument()
    expect(cardMenu(card).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    cleanup()
    // Its answers seen, no New; working, it leaves Recent for Working.
    const seen = setup({ outside: [...outside, mira({ seenAt: at(0) })] })
    expect(within(seen.col('Recent · Idle').getByRole('listitem', { name: 'Mira' })).queryByText('New')).not.toBeInTheDocument()
    cleanup()
    const working = setup({ outside: [...outside, mira({ lastTurn: 'in_progress', processRunning: true, lastActivityAt: at(1), recordActivityAt: at(1) })] })
    expect(working.col('Working').getAllByRole('listitem')[0]).toHaveAccessibleName('Mira')
    expect(working.col('Recent · Idle').queryByRole('listitem', { name: 'Mira' })).not.toBeInTheDocument()
  })

  it('places each session in its live column with where and when, no filing needed', () => {
    const { col } = setup()
    const harbor = col('Working').getByRole('listitem', { name: 'Harbor development' })
    // The provider is a glyph, named for screen readers; the line reads folder and age.
    expect(within(harbor).getByText('Claude')).toBeInTheDocument()
    expect(harbor).toHaveTextContent('harbor · 2m ago')
    // Working is never quiet: a turn gone silent with no process known to run it stopped, and shows its age in Recent.
    expect(col('Recent · Idle').getByRole('listitem', { name: 'Quiet ask' })).toHaveTextContent('45m ago')
    expect(screen.queryByText(/last seen working/i)).not.toBeInTheDocument()
    expect(col('Working').getByRole('listitem', { name: 'Long command' })).toBeInTheDocument()
    const finished = col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })
    expect(within(finished).getByText('Codex')).toBeInTheDocument()
    expect(finished).toHaveTextContent('contracts · 2m ago')
    expect(col('Previous work').getByRole('listitem', { name: 'Old ask' })).toBeInTheDocument()
    // Quiet past 30 days: off the board.
    expect(screen.queryByRole('listitem', { name: 'Ancient ask' })).not.toBeInTheDocument()
    // Column counts include tracked sessions: Working has two.
    expect(screen.getByRole('region', { name: 'Working' })).toHaveTextContent(/Working\s*2/)
  })

  it('each session shows its host before its project, with a one-line title', () => {
    const { col } = setup()
    const harbor = col('Working').getByRole('listitem', { name: 'Harbor development' })
    const codex = col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })
    expect(harbor.querySelector('[data-host]')!.parentElement!.nextElementSibling).toContainElement(within(harbor).getByText('harbor'))
    // Hovering the mark names the host right away.
    fireEvent.mouseEnter(harbor.querySelector('[data-host]')!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Hosted by Anthropic')
    fireEvent.mouseLeave(harbor.querySelector('[data-host]')!)
    fireEvent.mouseEnter(codex.querySelector('[data-host]')!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Hosted by OpenAI')
    // The full title is the one-line title's tooltip.
    expect(within(codex).getByTitle('Finished ask')).toHaveTextContent('Finished ask')
  })

  it('uses the Vortex for managed starts and keeps the provider, route and cost in the tooltip', () => {
    const managed = session({
      id: 'managed', kind: 'run', title: 'Release check', provider: 'claude', route: 'openrouter',
      startedByManagedAgent: true, cost: { usd: 2.5, partial: false, unpriced: [] },
    })
    const ordinary = session({ id: 'manual', kind: 'run', title: 'Orbit Managed check' })
    render(<BoardOf outside={[managed, ordinary]} now={NOW} />)
    const mark = screen.getByRole('listitem', { name: 'Release check' }).querySelector('[data-host="openrouter"]')!
    const usualMark = screen.getByRole('listitem', { name: 'Orbit Managed check' }).querySelector('[data-host="claude"]')!
    expect(mark.querySelector('img')).toHaveAttribute('src', orbitIcon)
    expect(mark.querySelector('svg')).toBeNull()
    expect(usualMark.querySelector('svg')).toBeInTheDocument()
    expect(usualMark.querySelector('img')).toBeNull()

    fireEvent.mouseEnter(mark)
    const tip = within(screen.getByRole('tooltip'))
    expect(tip.getByText('Started by Orbit Managed using Claude')).toBeInTheDocument()
    expect(tip.getByText('Hosted by OpenRouter')).toBeInTheDocument()
    expect(tip.getByText('$2.50 at API prices')).toBeInTheDocument()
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
    const harbor = col('Working').getByRole('listitem', { name: 'Harbor development' })
    fireEvent.mouseEnter(harbor.querySelector('[data-host]')!)
    expect(screen.getByRole('tooltip')).toHaveTextContent(/^Hosted by Anthropic$/)
    expect(within(harbor).queryByText(/API prices/)).toBeNull()
  })

  it('a card with extra folders shows +N after the folder name, every folder in the hover title', () => {
    const { col } = setup({ outside: [...outside, session({ id: 'x', firstMessage: 'Many folders', extraFolders: ['~/work/orbit', '~/work/cypress'] })] })
    const card = col('Recent · Idle').getByRole('listitem', { name: 'Many folders' })
    const label = within(card).getByText('harbor +2')
    expect(label).toHaveAttribute('title', '~/work/harbor\n~/work/orbit\n~/work/cypress')
    // A card without extras keeps the plain name.
    expect(within(col('Working').getByRole('listitem', { name: 'Harbor development' })).getByText('harbor')).toHaveAttribute('title', '~/work/harbor')
  })

  it('a session started in a worktree shows a branch mark left of its host mark, naming the worktree and its folder', () => {
    const { col } = setup({
      outside: [...outside, session({ id: 't', firstMessage: 'Tree ask', worktree: { name: 'fix-login', path: '~/work/harbor/.claude/worktrees/fix-login' } })],
    })
    const tree = col('Recent · Idle').getByRole('listitem', { name: 'Tree ask' })
    const mark = tree.querySelector('[data-worktree]')!
    // Left of the host mark, in the same corner.
    expect(mark.nextElementSibling).toBe(tree.querySelector('[data-host]'))
    expect(within(tree).getByText('In worktree fix-login')).toBeInTheDocument()
    fireEvent.mouseEnter(mark)
    const tip = within(screen.getByRole('tooltip'))
    expect(tip.getByText('Worktree fix-login')).toBeInTheDocument()
    expect(tip.getByText('~/work/harbor/.claude/worktrees/fix-login')).toBeInTheDocument()
    // A session outside a worktree has no mark.
    expect(col('Working').getByRole('listitem', { name: 'Harbor development' }).querySelector('[data-worktree]')).toBeNull()
  })

  it('a ticket chip sits before the title, and clicking it opens the ticket in Linear, not the thread', () => {
    const ticket = {
      id: 'SAMPLE-7548',
      title: 'Make imports resumable',
      description: null,
      url: 'https://linear.app/example-workspace/issue/SAMPLE-7548/move',
      status: 'In Progress',
      statusType: 'started' as const,
      updatedAt: null,
    }
    const onViewSession = vi.fn()
    const { col } = setup({ onViewSession, outside: [...outside, session({ id: 'k', firstMessage: 'Ticket ask', tickets: [ticket] })] })
    const card = col('Recent · Idle').getByRole('listitem', { name: 'Ticket ask' })
    const chip = within(card).getByRole('button', { name: 'Linear ticket SAMPLE-7548, In Progress' })
    const open = within(card).getByRole('button', { name: 'Open Ticket ask' })
    // Beside the title's button, never inside it, and before it.
    expect(open.contains(chip)).toBe(false)
    expect(chip.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // One ticket: a click opens its page in Linear, with no menu between.
    const openExternal = vi.fn(async () => {})
    vi.stubGlobal('orbit', { ...window.orbit, openExternal })
    fireEvent.click(chip)
    expect(openExternal).toHaveBeenCalledWith('https://linear.app/example-workspace/issue/SAMPLE-7548/move')
    expect(within(card).queryByRole('menu')).toBeNull()
    expect(onViewSession).not.toHaveBeenCalled()
    // A card without tickets has no chip.
    expect(within(col('Working').getByRole('listitem', { name: 'Harbor development' })).queryByRole('button', { name: /Linear ticket/ })).toBeNull()
  })

  it('keeps the accessible new output label and folds viewed sessions out of the way', () => {
    const { col } = setup()
    expect(within(col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })).getByText('New output')).toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: 'Seen ask' })).toBeNull()
    fireEvent.click(col('Recent · Idle').getByRole('button', { name: 'Viewed 1' }))
    expect(within(col('Recent · Idle').getByRole('listitem', { name: 'Seen ask' })).queryByText('New output')).not.toBeInTheDocument()
  })

  it('keeps the one-hour title band for working cards', () => {
    const { col } = setup()
    const fresh = col('Working').getByRole('listitem', { name: 'Harbor development' })
    const old = col('Previous work').getByRole('listitem', { name: 'Old ask' })
    expect(fresh.className).toMatch(/fresh/)
    expect(old.className).not.toMatch(/fresh/)
    expect(fresh.style.getPropertyValue('--card-status')).toBe('var(--status-working)')
    expect(old.style.getPropertyValue('--card-status')).toBe('var(--status-previous)')
    // Fresh means active in the last hour, measured from the record's newest write.
    cleanup()
    render(
      <BoardOf
        now={NOW}
        outside={[session({ id: 'in', firstMessage: 'Inside the hour', lastTurn: 'in_progress', processRunning: true, recordActivityAt: at(59) }), session({ id: 'out', firstMessage: 'Past the hour', lastTurn: 'in_progress', processRunning: true, recordActivityAt: at(61) })]}
      />,
    )
    expect(screen.getByRole('listitem', { name: 'Inside the hour' }).className).toMatch(/fresh/)
    expect(screen.getByRole('listitem', { name: 'Past the hour' }).className).not.toMatch(/fresh/)
  })

  it('a session whose turn ended with background jobs running is Working, labelled just Working', () => {
    render(
      <BoardOf
        now={NOW}
        outside={[
          session({ id: 'bg', firstMessage: 'Codex review running', jobs: fakeJobs(2) }),
          session({ id: 'bgc', firstMessage: 'Side review', parentId: 'bg', jobs: fakeJobs(1) }),
        ]}
      />,
    )
    const card = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Codex review running' })
    expect(card).toHaveTextContent('harbor · Working · 2m ago')
    expect(card.style.getPropertyValue('--card-status')).toBe('var(--status-working)')
    // The card counts its side session's job too.
    expect(within(card).getByTitle('Working in background: 3 jobs')).toBeInTheDocument()
  })

  it("the Working column's icon spins only while a card in it is working, not when empty or only in background", () => {
    const headIcon = () => screen.getByRole('heading', { name: 'Working' }).parentElement!.querySelector('svg')!
    const spins = () => /spin/.test(headIcon().getAttribute('class') ?? '')
    const board = (outside: OutsideRow[]) => <BoardOf now={NOW} outside={outside} />
    const { rerender } = render(board([]))
    expect(spins()).toBe(false)
    rerender(board([session({ id: 'bg', firstMessage: 'Codex review running', jobs: fakeJobs(2) })]))
    expect(within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Codex review running' })).toBeInTheDocument()
    expect(spins()).toBe(false)
    rerender(board([session({ id: 'bg', firstMessage: 'Codex review running', jobs: fakeJobs(2) }), session({ id: 'w', title: 'Harbor development', lastTurn: 'in_progress' })]))
    expect(spins()).toBe(true)
  })

  it("a card in background says only Working on its line and names its jobs (its side sessions' too) on hover", () => {
    const job = (id: string, name: string) => ({ id, kind: 'agent' as const, name, startedAt: null, activity: null })
    const { rerender } = render(
      <BoardOf now={NOW} outside={[session({ id: 'one', firstMessage: 'One job', jobs: [job('a1', 'Build approval box')] })]} />,
    )
    let card = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'One job' })
    expect(card).toHaveTextContent('harbor · Working · 2m ago')
    expect(card).not.toHaveTextContent('Build approval box')
    expect(within(card).getByTitle('Working in background: Build approval box')).toBeInTheDocument()
    rerender(
      <BoardOf
        now={NOW}
        outside={[
          session({ id: 'two', firstMessage: 'Two jobs', jobs: [job('a1', 'Build approval box')] }),
          session({ id: 'side', firstMessage: 'Side', parentId: 'two', jobs: [job('b1', 'codex review')] }),
        ]}
      />,
    )
    card = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Two jobs' })
    expect(card).toHaveTextContent('harbor · Working · 2m ago')
    expect(card).not.toHaveTextContent('codex review')
    expect(within(card).getByTitle('Working in background: 2 jobs: Build approval box, codex review')).toBeInTheDocument()
  })

  it('clicking a card opens its thread in Orbit; its menu opens it in its app', async () => {
    const onOpenOutside = vi.fn(async () => {})
    const onViewSession = vi.fn()
    const rows = [
      session({ id: 'app', firstMessage: 'In Claude desktop' }),
      session({ id: 'cx', provider: 'codex', firstMessage: 'In Codex', opensIn: 'codex' }),
      session({ id: 'starting', kind: 'run', cardKey: 'run:starting', title: 'Starting', opensIn: null }),
      session({ id: 'term', firstMessage: 'In a terminal', opensIn: null, resumeCommand: 'claude --resume 1234' }),
    ]
    render(<BoardOf now={NOW} onOpenOutside={onOpenOutside} onViewSession={onViewSession} outside={rows} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open In Claude desktop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open In a terminal' }))
    expect(onViewSession.mock.calls.map(([row]) => row.id)).toEqual(['app', 'term'])
    expect(onOpenOutside).not.toHaveBeenCalled()

    for (const [title, app] of [['In Claude desktop', 'Claude'], ['In Codex', 'Codex']] as const) {
      const card = screen.getByRole('listitem', { name: title })
      const menu = cardMenu(card)
      expect(menu.queryByRole('menuitem', { name: 'Rename' })).toBeNull()
      fireEvent.click(menu.getByRole('menuitem', { name: `Open in ${app}` }))
      expect(within(card).queryByRole('menu')).toBeNull()
    }
    await waitFor(() => expect(vi.mocked(onOpenOutside).mock.calls).toEqual([['app'], ['cx']]))
    expect(onViewSession).toHaveBeenCalledTimes(2)
    const terminal = cardMenu(screen.getByRole('listitem', { name: 'In a terminal' }))
    expect(terminal.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Copy session link', 'Linked work'])
    // No app, session ID or rename handler means no empty menu.
    expect(within(screen.getByRole('listitem', { name: 'Starting' })).queryByRole('button', { name: /More actions/ })).toBeNull()
    for (const b of screen.getAllByRole('button')) expect(b.querySelector('button')).toBeNull()
  })

  it("a live working card times its turn in place of its age, every second, its latest step on hover; a stale or finished one keeps its age", () => {
    clockAt(NOW)
    render(
      <BoardOf
        now={NOW}
        outside={[
          session({ id: 'w', title: 'Harbor development', lastTurn: 'in_progress', step: { tool: { name: 'Edit', summary: '/Users/c/work/harbor/src/collector.ts' }, text: null, startedAt: begun(72) } }),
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
    expect(card('Harbor development')).toHaveTextContent('harbor · Working 1m 12s, Edit collector.ts')
    expect(card('Harbor development')).not.toHaveTextContent('2m ago')
    expect(card('Seat counts')).toHaveTextContent('harbor · Working 42s, Ran pnpm test --run')
    // From an hour, hours and minutes.
    expect(card('Long haul')).toHaveTextContent('harbor · Working 1h 4m, Checking the empty state next.')
    // A turn that has shown no step yet is timed all the same; one whose start is unknown just says it works.
    expect(card('Just sent')).toHaveTextContent(/harbor · Working 3s$/)
    expect(card('Start unknown')).toHaveTextContent('harbor · Working, Reading the board.')
    // Hover names the step in full, the file's name rather than its path.
    fireEvent.mouseEnter(within(card('Harbor development')).getByText('Working 1m 12s'))
    expect(screen.getByRole('tooltip')).toHaveTextContent('Edit collector.ts')
    fireEvent.mouseLeave(within(card('Harbor development')).getByText('Working 1m 12s'))
    // It moves on every second.
    act(() => vi.advanceTimersByTime(1000))
    expect(card('Harbor development')).toHaveTextContent('harbor · Working 1m 13s')
    expect(card('Just sent')).toHaveTextContent(/harbor · Working 4s$/)
    // Stopped (silent, no process known to run it) and finished: their age, whatever step a late read left.
    expect(card('Quiet ask')).toHaveTextContent('45m ago')
    expect(card('Quiet ask')).not.toHaveTextContent('Working')
    expect(card('Finished ask')).toHaveTextContent('harbor · 2m ago')
    expect(card('Finished ask')).not.toHaveTextContent('Working')
    // A card working through a side session times that session's turn, and so does the side session's own row.
    const parent = card('Build the feature')
    expect(parent).toHaveTextContent('harbor · Working 10s, Search foldPrevious')
    // Opened half a second later, the row reads the same clock as its card: the two never show different seconds.
    act(() => vi.advanceTimersByTime(500))
    fireEvent.click(within(parent).getByRole('button', { name: '1 side session' }))
    const row = within(within(parent).getByRole('list', { name: 'Side sessions' })).getByRole('listitem')
    expect(row).toHaveTextContent('Collapse previousWorking 10s, Search foldPrevious')
    expect(row).not.toHaveTextContent('2m ago')
    act(() => vi.advanceTimersByTime(500))
    expect(parent).toHaveTextContent('harbor · Working 11s')
    expect(row).toHaveTextContent('Collapse previousWorking 11s')
  })

  it("a card working only through a side session times that session's turn, not one its own stale turn left", () => {
    clockAt(NOW)
    render(
      <BoardOf
        now={NOW}
        outside={[
          session({ id: 'p', title: 'Build the feature', lastTurn: 'in_progress', recordActivityAt: at(45), step: { tool: { name: 'Read', summary: 'a.ts' }, text: null, startedAt: begun(50 * 60) } }),
          session({ id: 'k', title: 'Collapse previous', parentId: 'p', lastTurn: 'in_progress', step: { tool: { name: 'Grep', summary: 'foldPrevious' }, text: null, startedAt: begun(9) } }),
        ]}
      />,
    )
    const parent = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Build the feature' })
    expect(parent).toHaveTextContent('harbor · Working 9s, Search foldPrevious')
    expect(parent).not.toHaveTextContent('Read a.ts')
  })

  it('a card in Needs you keeps its age, though a side session of its own still works', () => {
    clockAt(NOW)
    render(
      <BoardOf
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
    expect(card('Blank step')).toHaveTextContent('harbor · 2m ago')
    expect(card('Empty step')).toHaveTextContent('harbor · 2m ago')
    // A blank step of its own gives way to its working side session's turn.
    expect(card('Build the feature')).toHaveTextContent('harbor · Working 9s, Search foldPrevious')
  })

  it('a card whose turn ended while background jobs run keeps its jobs line, not a turn a late read left', () => {
    clockAt(NOW)
    render(
      <BoardOf
        now={NOW}
        outside={[session({ id: 'bg', title: 'Codex review running', jobs: fakeJobs(2), step: { tool: { name: 'Bash', summary: 'codex review' }, text: null, startedAt: begun(60) } })]}
      />,
    )
    const card = within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Codex review running' })
    expect(card).toHaveTextContent('harbor · Working · 2m ago')
    expect(card).not.toHaveTextContent('Working 1m')
    expect(card).not.toHaveTextContent('Bash codex review')
  })

  it('side sessions sit under the session that started them, collapsed to a count until opened', async () => {
    const onOpenOutside = vi.fn(async () => {})
    const onViewSession = vi.fn()
    render(
      <BoardOf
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

  it('clears the pointer focus marker on keyboard use or blur but keeps it through modifiers', () => {
    onTestFinished(trackPointerFocus())
    render(<BoardOf now={NOW} outside={[
      session({ id: 'p', title: 'Build' }),
      session({ id: 'c', title: 'Check', parentId: 'p', lastTurn: 'in_progress' }),
    ]} />)
    const toggle = screen.getByRole('button', { name: '1 side session' })
    toggle.focus()
    fireEvent.click(toggle.querySelector('svg')!, { detail: 1 })
    fireEvent.keyDown(toggle, { key: 'Shift', shiftKey: true })
    fireEvent.keyDown(toggle, { key: 'Meta', metaKey: true })
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('data-pointer-focus')
    fireEvent.keyDown(toggle, { key: 'ArrowDown' })
    expect(toggle).not.toHaveAttribute('data-pointer-focus')
    fireEvent.click(toggle, { detail: 1 })
    fireEvent.click(toggle, { detail: 0 })
    expect(toggle).not.toHaveAttribute('data-pointer-focus')
    fireEvent.click(toggle, { detail: 1 })
    toggle.blur()
    toggle.focus()
    expect(toggle).not.toHaveAttribute('data-pointer-focus')
  })

  it('summarizes 65 side sessions, filtering working and recent unseen results without losing older rows', () => {
    const parent = session({ id: 'p', title: 'Launch' })
    const child = (id: string, over: Partial<OutsideRow>) => session({ id, title: id, parentId: 'p', ...over })
    const old = Array.from({ length: 61 }, (_, i) => child(`Older ${i}`, { lastActivityAt: at(1600), recordActivityAt: at(1600) }))
    const seen = child('Seen', { seenAt: at(1) })
    const rows = [parent, ...old, seen, child('Fresh', {}), child('Active', { lastTurn: 'in_progress' }), child('Jobs', { jobs: fakeJobs(2) })]
    const { rerender } = render(<BoardOf now={NOW} outside={rows} />)
    const card = within(screen.getByRole('listitem', { name: 'Launch' }))
    const all = card.getByRole('button', { name: '65 side sessions' })
    expect(all).toHaveTextContent(/^65$/)
    expect(all.querySelectorAll('svg')).toHaveLength(2)
    const working = card.getByRole('button', { name: '2 side sessions working' })
    const fresh = card.getByRole('button', { name: '1 side session with new output' })
    const list = () => within(card.getByRole('list', { name: 'Side sessions' })).getAllByRole('listitem')
    fireEvent.click(working)
    expect(list().map((li) => within(li).getByRole('button', { name: /^Open [^ ]+$/ }).textContent)).toEqual(['Active', 'Jobs'])
    fireEvent.click(fresh)
    expect(working).toHaveAttribute('aria-expanded', 'false')
    expect(list().map((li) => within(li).getByRole('button', { name: /^Open [^ ]+$/ }).textContent)).toEqual(['Fresh'])
    fireEvent.click(all)
    expect(list()).toHaveLength(65)
    fireEvent.click(fresh)
    within(list()[0]!).getByRole('button', { name: 'Open Fresh' }).focus()
    rerender(<BoardOf now={NOW} outside={rows.filter((r) => r.id !== 'Fresh')} />)
    expect(card.queryByRole('list')).toBeNull()
    expect(all).toHaveFocus()
    expect(card.queryByRole('button', { name: /with new output/ })).toBeNull()
    rerender(<BoardOf now={NOW} outside={rows} />)
    expect(card.queryByRole('list')).toBeNull()
  })

  it('shows one review shortcut and lets the waiting count find every request, including a direct approval', async () => {
    const approval = { source: 'pending', id: 'deploy' } as const
    const onApprove = vi.fn(async () => ({ ok: true as const }))
    const onViewSession = vi.fn()
    setup({
      outside: [
        session({ id: 'p', title: 'Release' }),
        session({ id: 'a', title: 'Notes', parentId: 'p', needsYou: true, waitingReason: 'question' }),
        session({ id: 'b', title: 'Deploy', parentId: 'p', needsYou: true, waitingReason: 'approval', approval }),
        session({ id: 'c', title: 'Manual', parentId: 'p', seenAt: at(0) }),
      ],
      onApprove, onViewSession,
    })
    const card = within(screen.getByRole('listitem', { name: 'Release' }))
    expect(card.getByRole('button', { name: 'Review Deploy' })).toHaveAccessibleDescription('Approval')
    fireEvent.click(card.getByRole('button', { name: 'Review Deploy' }))
    expect(onViewSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'b' }))
    await act(async () => fireEvent.click(card.getByRole('button', { name: 'Approve? Deploy' })))
    expect(onApprove).toHaveBeenCalledExactlyOnceWith(approval)
    expect(onViewSession).toHaveBeenCalledTimes(1)
    fireEvent.click(card.getByRole('button', { name: '2 side sessions awaiting you' }))
    const list = within(card.getByRole('list', { name: 'Side sessions' }))
    expect(list.getAllByRole('listitem')).toHaveLength(2)
    expect(list.getByText('Notes')).toBeInTheDocument()
    expect(list.getByText('Deploy')).toBeInTheDocument()
  })

  it('closes the waiting list when only the request in the review row remains', () => {
    const rows = [
      session({ id: 'p', title: 'Launch' }),
      session({ id: 'a', parentId: 'p', title: 'Copy', needsYou: true }),
      session({ id: 'b', parentId: 'p', title: 'Images', needsYou: true }),
    ]
    const { rerender } = render(<BoardOf now={NOW} outside={rows} />)
    fireEvent.click(screen.getByRole('button', { name: '2 side sessions awaiting you' }))
    expect(screen.getByRole('list', { name: 'Side sessions' })).toBeInTheDocument()
    rerender(<BoardOf now={NOW} outside={rows.slice(0, 2)} />)
    expect(screen.queryByRole('list', { name: 'Side sessions' })).toBeNull()
    expect(screen.queryByRole('button', { name: /awaiting you/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Review Copy' })).toBeInTheDocument()
  })

  it('returns focus to the stack when a focused activity count disappears', () => {
    const parent = session({ id: 'p', title: 'Build', lastTurn: 'in_progress' })
    const child = session({ id: 'c', title: 'Test', parentId: 'p', lastTurn: 'in_progress' })
    const { rerender } = render(<BoardOf now={NOW} outside={[parent, child]} />)
    screen.getByRole('button', { name: '1 side session working' }).focus()
    rerender(<BoardOf now={NOW} outside={[parent, { ...child, lastTurn: 'completed' }]} />)
    expect(screen.getByRole('button', { name: '1 side session' })).toHaveFocus()
    rerender(<BoardOf now={NOW} outside={[parent]} />)
    expect(screen.getByRole('button', { name: 'Open Build' })).toHaveFocus()
  })

  it('closes an open menu when a provider link arrives instead of changing the highlighted action', () => {
    const row = session({ id: 'a', title: 'Notes', opensIn: null })
    const props = { now: NOW, onRenameRow: vi.fn() }
    const { rerender } = render(<BoardOf {...props} outside={[row]} />)
    const card = screen.getByRole('listitem', { name: 'Notes' })
    expect(cardMenu(card).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    rerender(<BoardOf {...props} outside={[{ ...row, opensIn: 'claude' }]} />)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: 'More actions for Notes' })).toHaveFocus()
    expect(cardMenu(card).getByRole('menuitem', { name: 'Open in Claude' })).toBeInTheDocument()
    // A title alone changes neither the actions nor the selection.
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' })
    rerender(<BoardOf {...props} outside={[{ ...row, title: 'Project notes', opensIn: 'claude' }]} />)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Enter' })
    expect(screen.getByRole('textbox', { name: 'Session name' })).toHaveValue('Project notes')
  })

  it('copies the native link straight from a text-only menu and keeps Linked work on the same session', async () => {
    const { writeText } = mockClipboard()
    const inspect = vi.fn()
    window.addEventListener(SHOW_LINKS, inspect)
    onTestFinished(() => window.removeEventListener(SHOW_LINKS, inspect))
    setup({ outside: [session({ id: 'local', title: 'Notes', provider: 'codex', opensIn: 'codex', cardKey: 'codex:native-id' })] })
    const card = screen.getByRole('listitem', { name: 'Notes' })
    const trigger = within(card).getByRole('button', { name: 'More actions for Notes' })
    expect(trigger.querySelector('.lucide-ellipsis-vertical')).not.toBeNull()
    expect(within(card).queryByRole('button', { name: 'Linked work' })).toBeNull()
    const menu = cardMenu(card)
    expect(menu.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Open in Codex', 'Rename', 'Copy session link', 'Linked work'])
    expect(screen.getByRole('menu').querySelector('svg')).toBeNull()
    fireEvent.click(menu.getByRole('menuitem', { name: 'Copy session link' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('orbit://session/codex/native-id')
    expect(inspect).not.toHaveBeenCalled()
    expect(await within(card).findByText('Link copied')).toBeVisible()
    expect(trigger).toHaveFocus()
    fireEvent.click(cardMenu(card).getByRole('menuitem', { name: 'Linked work' }))
    expect(within(card).queryByText('Link copied')).toBeNull()
    expect(inspect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: { address: { url: 'orbit://session/codex/native-id' } } }))
  })

  it('offers link actions on a side session without plugins and reports a failed copy', async () => {
    const { writeText } = mockClipboard()
    writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'))
    setup({ outside: [session({ id: 'p', title: 'Parent' }), session({ id: 'c', title: 'Child', parentId: 'p' })] })
    fireEvent.click(screen.getByRole('button', { name: '1 side session' }))
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Child' }))
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Enter' })
    expect(writeText).toHaveBeenCalledExactlyOnceWith('orbit://session/claude/c')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not copy link')
  })

  it('closes the side menu when a native link arrives ahead of the highlighted plugin action', () => {
    const parent = session({ id: 'p', title: 'Parent' })
    const child = session({ kind: 'run', id: 'c', title: 'Child', parentId: 'p', opensIn: null })
    const sessionExtensions = { menuKey: 'test', items: () => [{ label: 'Inspect', onSelect: vi.fn() }], labels: () => null }
    const board = (cardKey: string) => <BoardOf now={NOW} outside={[parent, { ...child, cardKey }]} sessionExtensions={sessionExtensions} />
    const view = render(board('run:c'))
    fireEvent.click(screen.getByRole('button', { name: '1 side session' }))
    const trigger = screen.getByRole('button', { name: 'More actions for Child' })
    fireEvent.click(trigger)
    expect(screen.getByRole('menuitem', { name: 'Inspect' })).toHaveAttribute('data-active')
    view.rerender(board('claude:native'))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()
    fireEvent.click(trigger)
    expect(screen.getByRole('menuitem', { name: 'Copy session link' })).toBeVisible()
  })

  it('a run without a provider app or session link still offers Rename alone', () => {
    setup({ outside: [session({ id: 'g', kind: 'run', cardKey: 'run:g', provider: 'gemini', opensIn: null, title: 'Notes' })] })
    const menu = cardMenu(screen.getByRole('listitem', { name: 'Notes' }))
    expect(menu.getAllByRole('menuitem')).toHaveLength(1)
    expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
  })

  it('a side session waiting on Chad brings its parent into Needs you, naming the child', () => {
    render(
      <BoardOf
        now={NOW}
        outside={[session({ id: 'p', title: 'Build the feature' }), session({ id: 'c', title: 'Approve the schema', parentId: 'p', needsYou: true })]}
      />,
    )
    const card = within(screen.getByRole('region', { name: 'Needs you' })).getByRole('listitem', { name: 'Build the feature' })
    expect(within(card).getByRole('button', { name: 'Review Approve the schema' })).toHaveTextContent('Review')
    expect(within(card).getByRole('button', { name: '1 side session' })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'Mark Build the feature done' })).toHaveAttribute('aria-pressed', 'false')
    cleanup()
    // Marked done itself: the lifted card's check still reads done (so no fresh band), and its age is its newest side session's.
    render(
      <BoardOf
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

  it('every session card, an outside session and a run alike, offers Rename in its menu', () => {
    const { col } = setup({
      outside: [...outside, session({ id: 'run1', kind: 'run', firstMessage: 'Run ask', cardKey: 'run:run1' })],
    })
    const cards = [
      col('Working').getByRole('listitem', { name: 'Harbor development' }),
      col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' }),
      col('Recent · Idle').getByRole('listitem', { name: 'Run ask' }),
      col('Previous work').getByRole('listitem', { name: 'Old ask' }),
    ]
    for (const card of cards) {
      const menu = cardMenu(card)
      expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
      fireEvent.keyDown(within(card).getByRole('menu'), { key: 'Escape' })
      expect(within(card).queryByRole('menu')).not.toBeInTheDocument()
      expect(within(card).getByRole('button', { name: /^More actions/ })).toHaveFocus()
    }
  })

  it("Rename turns a card's title into a field; Enter saves the new title through onRenameRow, for an outside session and a run", async () => {
    const { col, onRenameRow } = setup({
      outside: [...outside, session({ id: 'run1', kind: 'run', firstMessage: 'Run ask', cardKey: 'run:run1' })],
    })
    const rename = async (name: string, next: string) => {
      const card = col('Recent · Idle').getByRole('listitem', { name })
      fireEvent.click(cardMenu(card).getByRole('menuitem', { name: 'Rename' }))
      const field = within(card).getByRole('textbox', { name: 'Session name' })
      expect(field).toHaveValue(name)
      expect(field).toHaveFocus()
      // While its title is a field, the title opens nothing.
      expect(within(card).queryByRole('button', { name: `Open ${name}` })).not.toBeInTheDocument()
      fireEvent.change(field, { target: { value: next } })
      fireEvent.keyDown(field, { key: 'Enter' })
      expect(within(card).queryByRole('textbox')).not.toBeInTheDocument()
    }
    await rename('Finished ask', 'Legal research')
    await waitFor(() => expect(onRenameRow).toHaveBeenCalledWith(expect.objectContaining({ id: 'r', kind: 'outside' }), 'Legal research'))
    await rename('Run ask', 'Release run')
    await waitFor(() => expect(onRenameRow).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'run1', kind: 'run' }), 'Release run'))
    expect(onRenameRow).toHaveBeenCalledTimes(2)
  })

  it('Escape leaves the title as it was, a blur saves a changed one, and an unchanged or empty one saves nothing', async () => {
    const { col, onRenameRow } = setup()
    const card = () => col('Recent · Idle').getByRole('listitem', { name: /^(Finished ask|Legal research)$/ })
    const open = () => {
      fireEvent.click(cardMenu(card()).getByRole('menuitem', { name: 'Rename' }))
      return within(card()).getByRole('textbox', { name: 'Session name' })
    }
    let field = open()
    fireEvent.change(field, { target: { value: 'Something else' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(within(card()).getByRole('button', { name: 'Open Finished ask' })).toBeInTheDocument()
    field = open()
    fireEvent.blur(field)
    field = open()
    fireEvent.change(field, { target: { value: '   ' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onRenameRow).not.toHaveBeenCalled()
    field = open()
    fireEvent.change(field, { target: { value: 'Legal research' } })
    fireEvent.blur(field)
    await waitFor(() => expect(onRenameRow).toHaveBeenCalledWith(expect.objectContaining({ id: 'r' }), 'Legal research'))
  })

  it('a board given no onRenameRow offers no Rename', () => {
    render(<BoardOf outside={outside} now={NOW} />)
    expect(cardMenu(screen.getByRole('listitem', { name: 'Finished ask' })).queryByRole('menuitem', { name: 'Rename' })).toBeNull()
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
    await waitFor(() => expect(onSetRowDone).toHaveBeenCalledWith(expect.objectContaining({ id: 'r' }), true, expect.any(Function)))
    cleanup()
    render(
      <BoardOf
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
    await waitFor(() => expect(onSetRowDone).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'm' }), false, expect.any(Function)))
  })

  it('each side session has its own check: marking one marks only it, and each shows its own done', async () => {
    const onSetRowDone = vi.fn(async () => {})
    render(
      <BoardOf
        now={NOW}
        onSetRowDone={onSetRowDone}
        outside={[
          session({ id: 'p', firstMessage: 'Parent ask' }),
          session({ id: 'c1', firstMessage: 'First side', parentId: 'p', markedDoneAt: at(1) }),
          session({ id: 'c2', firstMessage: 'Second side', parentId: 'p' }),
          session({ id: 'g', firstMessage: 'Grandchild', parentId: 'c2' }),
        ]}
      />,
    )
    const card = within(screen.getByRole('region', { name: 'Recent · Idle' })).getByRole('listitem', { name: 'Parent ask' })
    fireEvent.click(within(card).getByRole('button', { name: '3 side sessions' }))
    const list = within(within(card).getByRole('list', { name: 'Side sessions' }))
    const pressed = (name: string) => within(card).getByRole('button', { name: `Mark ${name} done` }).getAttribute('aria-pressed')
    // The card's own check is its top session's; each side session's says its own.
    expect(['Parent ask', 'First side', 'Second side', 'Grandchild'].map(pressed)).toEqual(['false', 'true', 'false', 'false'])
    fireEvent.click(list.getByRole('button', { name: 'Mark Grandchild done' }))
    await waitFor(() => expect(onSetRowDone).toHaveBeenCalledTimes(1))
    expect(onSetRowDone).toHaveBeenCalledWith(expect.objectContaining({ id: 'g' }), true, expect.any(Function))
    fireEvent.click(list.getByRole('button', { name: 'Mark First side done' }))
    await waitFor(() => expect(onSetRowDone).toHaveBeenCalledTimes(2))
    expect(onSetRowDone).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c1' }), false, expect.any(Function))
    // No button nests in another.
    for (const b of within(card).getAllByRole('button')) expect(b.querySelector('button')).toBeNull()
  })

  it('the menu button says what it does on hover', () => {
    const { col } = setup()
    const trigger = within(col('Recent · Idle').getByRole('listitem', { name: 'Finished ask' })).getByRole('button', { name: 'More actions for Finished ask' })
    fireEvent.mouseEnter(trigger.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('More')
  })
})

describe('Board on the fixture bridge', () => {
  it.each(['outside', 'run'] as const)('renders only the changed %s card and skips an unchanged broadcast', async (kind) => {
    const now = Date.now()
    vi.useFakeTimers({ now })
    onTestFinished(() => { vi.useRealTimers() })
    const bridge = createFixtureBridge()
    const fire = broadcasts(bridge)
    const rows = Array.from({ length: 118 }, (_, i) => outsideRow({ kind, id: `row-${i}`, title: `Card ${i}` }))
    rows[0]!.jobs = [{ ...fakeJobs(1)[0]!, name: 'Build project' }]
    rows[2]!.parentId = rows[1]!.id
    if (kind === 'outside') bridge.outside.list = async () => structuredClone(rows)
    else bridge.sessions.list = async (ids) => structuredClone(ids ? rows.filter((row) => ids.includes(row.id)) : rows)

    // Every CardView renders one CardSignals, with the card's own row first.
    const cards = vi.spyOn(signals, 'CardSignals')
    const commits = vi.fn()
    onTestFinished(() => cards.mockRestore())
    // Drain the initial bridge reads before counting, with unrelated clock ticks held still.
    await act(async () => {
      render(<Profiler id="Home" onRender={commits}><App bridge={bridge} /></Profiler>)
    })
    // Scope each assertion to its card. Walking the full board for every query
    // can cost more than the renders this test counts.
    const card = (index: number) => within(document.querySelector<HTMLElement>(`li[data-card-key="${rows[index]!.cardKey}"]`)!)
    expect(card(117).getByText('Card 117')).toBeInTheDocument()
    const rendered = () => cards.mock.calls.map(([{ rows }]) => rows[0]!.id)
    expect(commits).toHaveBeenCalled()
    expect(new Set(rendered()).size).toBe(117)
    expect(card(0).getByTitle(/Working in background: .*Build project/)).toBeInTheDocument()
    expect(card(1).getByLabelText('1 side session')).toBeInTheDocument()
    cards.mockClear()
    commits.mockClear()
    await fire({ kind: 'outside' })
    expect(commits).not.toHaveBeenCalled()
    expect(rendered()).toEqual([])

    vi.setSystemTime(now + 100)
    rows[4]!.title = 'Updated card'
    await fire({ kind: kind === 'run' ? 'sessions' : 'outside' })
    expect(rendered()).toEqual([rows[4]!.id])
    expect(card(4).getByText('Updated card')).toBeInTheDocument()
  })

  it('updates two streaming cards between Home edits without rerendering the start controls', async () => {
    const now = Date.now()
    const active = new Date(now).toISOString()
    const quiet = Array.from({ length: 238 }, (_, i) => outsideRow({ id: `quiet-${i}`, lastActivityAt: active }))
    let live = ['a', 'b'].map((id) => outsideRow({
      id, kind: 'run', title: `Streaming ${id}`, lastActivityAt: active, lastTurn: 'in_progress', processRunning: true,
    }))
    const bridge = createFixtureBridge({
      settings: { 'ui.selected': 'board', 'composer.openStarted': 'stay' },
      outside: quiet,
    })
    const fire = broadcasts(bridge)
    bridge.sessions.list = async (ids) => ids ? live.filter((row) => ids.includes(row.id)) : live
    const renderStart = vi.spyOn(startComposer, 'StartComposer')
    onTestFinished(() => renderStart.mockRestore())
    const start = vi.spyOn(bridge.sessions, 'start')
    // A card can appear before the composer's settings and folders finish loading.
    // Drain those initial reads before counting renders caused by typing and streaming.
    await act(async () => { render(<App bridge={bridge} />) })
    const box = screen.getByRole<HTMLTextAreaElement>('combobox', { name: 'Message' })
    const working = within(screen.getByRole('region', { name: 'Working' }))
    expect(working.getByRole('listitem', { name: 'Streaming a' })).toBeInTheDocument()
    act(() => box.focus())
    expect(renderStart).toHaveBeenCalled()
    renderStart.mockClear()
    for (const [index, typed] of ['Draft', 'Draft to', 'Draft to send'].entries()) {
      fireEvent.change(box, { target: { value: typed } })
      box.setSelectionRange(1, 3)
      fireEvent.select(box)
      const written = new Date(now + (index + 1) * 75).toISOString()
      live = live.map((row) => ({
        ...row, lastActivityAt: written, recordActivityAt: written,
        step: { tool: null, text: `Update ${index + 1} for ${row.id}.` },
      }))
      await fire({ kind: 'mcpProgress', runId: 'a' })
      await fire({ kind: 'sessions', runIds: ['a', 'b'] })
      for (const id of ['a', 'b']) {
        expect(working.getByRole('listitem', { name: `Streaming ${id}` })).toHaveTextContent(`Update ${index + 1} for ${id}.`)
      }
      expect(box).toHaveFocus()
      expect(box).toHaveValue(typed)
      expect([box.selectionStart, box.selectionEnd]).toEqual([1, 3])
    }
    expect(renderStart).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
    expect(start).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Draft to send' })))
  })

  it('shows tracked sessions in their columns, with no way to hide them', async () => {
    const bridge = createFixtureBridge({
      settings: { 'ui.selected': 'board' },
      outside: [
        outsideRow({ id: 's1', title: 'Harbor development', firstMessage: 'Placeholder', folder: '~/work/harbor', lastTurn: 'in_progress' }),
      ],
    })
    render(<App bridge={bridge} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    expect(await within(working).findByRole('listitem', { name: 'Harbor development' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Hide / })).not.toBeInTheDocument()
  })

  it('the sample shows a card working in background with a side session also in it', async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    const card = await within(working).findByRole('listitem', { name: 'Harbor: review gate' })
    expect(card).toHaveTextContent('Working · 4m ago')
    expect(card).not.toHaveTextContent('codex review')
    expect(within(card).getByTitle('Working in background: 2 jobs: codex review, Build approval box')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '1 side session' })).toBeInTheDocument()
  })
})

describe('Board card tools on the fixture bridge', () => {
  it('the sample shows the newest unread session ahead of an older unread pin and the Orbit UI group lifted by its waiting member', async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    const recent = await screen.findByRole('region', { name: 'Recent · Idle' })
    await within(recent).findByRole('button', { name: 'Unpin Pull the public pricing pages into a table' })
    expect(within(recent).getAllByRole('listitem')[0]).toHaveAccessibleName('Check the MSA limitation of liability against our template')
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
    // A key that names no card is refused.
    await expect(bridge.board.pin('nope:vendor', true)).rejects.toThrow()
    await bridge.board.pin('claude:fixture-o2', true)
    // A key, or a key to move before, that is not pinned is refused.
    await expect(bridge.board.movePin('claude:fixture-o1', null)).rejects.toThrow()
    await expect(bridge.board.movePin('claude:fixture-o2', 'claude:fixture-o1')).rejects.toThrow()
    await bridge.board.movePin('claude:fixture-o2', 'codex:fixture-o5')
    expect((await bridge.board.layout()).pinned).toEqual(['claude:fixture-o2', 'codex:fixture-o5'])
    await bridge.board.movePin('claude:fixture-o2', null)
    expect((await bridge.board.layout()).pinned).toEqual(['codex:fixture-o5', 'claude:fixture-o2'])
    await expect(bridge.board.group(['claude:fixture-o1'], 'Solo')).rejects.toThrow()
    await expect(bridge.board.rename('group-orbit', '   ')).rejects.toThrow()
    // One broadcast per write that went through: group, pin, leave, pin, and the two moves.
    expect(events.filter((k) => k === 'board')).toHaveLength(6)
  })
})

describe('Board host filter', () => {
  const NOW = Date.parse('2026-11-30T12:00:00Z')
  const recent = new Date(NOW - 60_000).toISOString()
  const row = (id: string, provider: OutsideRow['provider'], title: string): OutsideRow =>
    outsideRow({ id, provider, title, folder: '~/work', lastActivityAt: recent, opensIn: provider })
  const sessions = [
    row('s1', 'claude', 'Claude session'),
    row('s2', 'codex', 'Codex session'),
    row('s5', 'claude', 'Second Claude session'),
    row('s6', 'codex', 'Second Codex session'),
    row('s7', 'codex', 'Third Codex session'),
  ]
  const show = () => render(<BoardOf outside={sessions} now={NOW} />)
  const titles = () => within(screen.getByRole('region', { name: 'Recent · Idle' })).getAllByRole('listitem').map((li) => li.textContent ?? '')
  const shown = (name: string) => titles().some((t) => t.includes(name))

  it('shows everything until a host is picked; a host shows only its sessions', () => {
    show()
    expect(titles()).toHaveLength(5)
    const openai = screen.getByRole('button', { name: 'OpenAI only' })
    fireEvent.mouseEnter(openai.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Show only OpenAI')
    fireEvent.click(openai)
    expect(openai).toHaveAttribute('aria-pressed', 'true')
    expect(['Codex session', 'Second Codex session', 'Third Codex session'].every(shown)).toBe(true)
    expect(['Claude session', 'Second Claude session'].some(shown)).toBe(false)
    expect(within(screen.getByRole('region', { name: 'Recent · Idle' })).getByText('3')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    expect(openai).toHaveAttribute('aria-pressed', 'false')
    expect(['Claude session', 'Second Claude session'].every(shown)).toBe(true)
    expect(shown('Codex session')).toBe(false)
    expect(within(screen.getByRole('region', { name: 'Recent · Idle' })).getByText('2')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    expect(titles()).toHaveLength(5)
  })

  it('combines Orbit ownership with a host, restores the combination and reveals a hidden pinned card', () => {
    const rows = sessions.map((s, i): OutsideRow => i < 2 ? { ...s, kind: 'run', startedByManagedAgent: true } : s)
    const board = (focus?: { cardKey: string }) => <BoardOf outside={rows} now={NOW} focus={focus} />
    render(board())
    const orbit = () => screen.getByRole('button', { name: 'Managed by Orbit' })
    fireEvent.click(orbit())
    expect(titles()).toHaveLength(2)
    expect(shown('Claude session')).toBe(true)
    expect(shown('Codex session')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(titles()).toHaveLength(1)
    expect(shown('Codex session')).toBe(true)
    cleanup()
    const view = render(board())
    expect(orbit()).toHaveAttribute('aria-pressed', 'true')
    expect(titles()).toHaveLength(1)
    view.rerender(board({ cardKey: rows[2]!.cardKey }))
    expect(orbit()).toHaveAttribute('aria-pressed', 'false')
    expect(titles()).toHaveLength(5)
    expect(shown('Second Claude session')).toBe(true)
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
    expect(titles()).toHaveLength(5)
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(shown('Claude session')).toBe(false)
    get.mockRestore()
    set.mockRestore()
  })

  it('lists every provider, Gemini as Google: a pick shows only Gemini work, and is remembered across a restart', () => {
    const withGemini = [...sessions, row('s3', 'gemini', 'Gemini session')]
    const showAll = () => render(<BoardOf outside={withGemini} now={NOW} />)
    showAll()
    const hosts = within(screen.getByRole('group', { name: 'Filter by host' })).getAllByRole('button')
    expect(hosts.map((b) => b.getAttribute('aria-label'))).toEqual(['Anthropic only', 'OpenAI only', 'Google only', 'GitHub only'])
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

  it('the ChatGPT dot has no mark of its own: its session shows under OpenAI, not Anthropic', () => {
    const withDot = [...sessions, row('s4', 'dot', 'Pip')]
    render(<BoardOf outside={withDot} now={NOW} />)
    const hosts = within(screen.getByRole('group', { name: 'Filter by host' })).getAllByRole('button')
    expect(hosts.map((b) => b.getAttribute('aria-label'))).toEqual(['Anthropic only', 'OpenAI only', 'Google only', 'GitHub only'])
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(['Pip', 'Codex session'].every(shown)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    expect(shown('Pip')).toBe(false)
  })

  it('a host the filter no longer offers (the dot, stored by a build that had it) starts unfiltered', () => {
    localStorage.setItem('orbit.board.host', 'dot')
    show()
    expect(titles()).toHaveLength(5)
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
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
  // Two sessions in Previous work (one quiet for days, one marked done) and one working.
  const rows = [
    outsideRow({ id: 'pa', title: 'Pricing archive', lastActivityAt: ago(5 * 24), recordActivityAt: ago(5 * 24) }),
    outsideRow({ id: 'ln', title: 'Launch notes', lastActivityAt: ago(30), recordActivityAt: ago(30), markedDoneAt: ago(26) }),
    outsideRow({ id: 'dm', title: 'Data migration', lastTurn: 'in_progress', processRunning: true }),
  ]
  // The shell holds the fold (usePreviousFold) and hands it to the board; this stands in for the shell.
  function Folding({ settings, tasks }: { settings: ReturnType<typeof memorySettings>; tasks?: BoardProps['tasks'] }) {
    return <BoardOf outside={rows} fold={usePreviousFold(settings)} tasks={tasks} />
  }

  it('shares the column without another read, closes a task in place and opens either view from the strip', async () => {
    const { todos } = sampleSeed()
    const bridge = createFixtureBridge({ outside: rows, todos, settings: { 'ui.selected': 'board' } })
    const list = vi.spyOn(bridge.todos, 'list')
    const close = vi.spyOn(bridge.todos, 'close')
    render(<App bridge={bridge} />)
    const show = await screen.findByRole('button', { name: 'Show Tasks' })
    await screen.findByRole('tab', { name: 'Tasks 1' })
    const reads = list.mock.calls.length
    const working = screen.getByRole('listitem', { name: 'Data migration' })
    fireEvent.click(show)
    expect(show).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('listitem', { name: 'Pricing archive' })).toBeNull()
    expect(screen.getByRole('listitem', { name: 'Data migration' })).toBe(working)
    fireEvent.click(screen.getByRole('button', { name: 'Show Previous work' }))
    expect(screen.queryByRole('button', { name: 'Close Follow up with Northwind' })).toBeNull()
    fireEvent.click(show)
    expect(list).toHaveBeenCalledTimes(reads)
    expect(show).toHaveAccessibleDescription('5')
    expect(screen.getByRole('button', { name: 'Open task Follow up with Northwind' })).toHaveAccessibleDescription('Today')
    expect(screen.getByRole('button', { name: 'Open task Separate PR for the retry logic' })).toHaveAccessibleDescription('Rename the billing webhook handlers')
    const closeTask = screen.getByRole('button', { name: 'Close Follow up with Northwind' })
    closeTask.focus()
    fireEvent.click(closeTask, { detail: 0 })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Close Follow up with Northwind' })).toBeNull())
    expect(close).toHaveBeenCalledTimes(1)
    expect(show).toHaveFocus()
    expect(show).toHaveAccessibleDescription('4')
    expect(screen.getByRole('tab', { name: 'Tasks' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Tasks' }))
    expect(screen.getByRole('button', { name: 'Expand Tasks' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Expand Previous work' }))
    expect(within(previous()).getByRole('listitem', { name: 'Pricing archive' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Previous work' }))
    fireEvent.click(screen.getByRole('button', { name: 'Expand Tasks' }))
    expect(screen.getByRole('button', { name: 'Collapse Tasks' })).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Open task Separate PR for the retry logic' })).toBeInTheDocument()
  })

  it('keeps focus on the adjacent close action when clearing a list', async () => {
    const { todos } = sampleSeed()
    const bridge = createFixtureBridge({ todos, settings: { 'ui.selected': 'board' } })
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show Tasks' }))
    fireEvent.click(await screen.findByRole('button', { name: /Checks 3/ }))
    const checks = within(screen.getByRole('region', { name: 'Checks' }))
    const [first, second, third] = checks.getAllByRole('button', { name: /^Close / })
    first!.focus()
    fireEvent.click(first!, { detail: 0 })
    await waitFor(() => expect(second).toHaveFocus())
    fireEvent.click(second!, { detail: 0 })
    await waitFor(() => expect(third).toHaveFocus())
    fireEvent.click(third!, { detail: 0 })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close Separate PR for the retry logic' })).toHaveFocus())
  })

  it('hands focus to a surviving control when all the checks disappear together', async () => {
    const { todos } = sampleSeed()
    const bridge = createFixtureBridge({ todos, settings: { 'ui.selected': 'board' } })
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show Tasks' }))
    fireEvent.click(await screen.findByRole('button', { name: /Checks 3/ }))
    const checks = within(screen.getByRole('region', { name: 'Checks' }))
    checks.getAllByRole('button', { name: /^Close / }).at(-1)!.focus()
    await act(async () => {
      await Promise.all(todos!.filter(t => t.kind === 'check').map(t => bridge.todos.close(t.id)))
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close Separate PR for the retry logic' })).toHaveFocus())
  })

  it('lands on the chosen check and remembers the Tasks drawer on return', async () => {
    const { todos } = sampleSeed()
    const bridge = createFixtureBridge({ todos, settings: { 'ui.selected': 'board' } })
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show Tasks' }))
    const checks = await screen.findByRole('button', { name: /Checks 3/ })
    expect(screen.queryByRole('button', { name: /Open task After the update/ })).toBeNull()
    fireEvent.click(checks)
    fireEvent.click(screen.getByRole('button', { name: /Open task After the update/ }))
    expect(await screen.findByRole('listitem', { name: /^After the update/ })).toHaveAttribute('data-flash')
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    expect(await screen.findByRole('button', { name: 'Show Tasks' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('reveals a filtered previous card targeted while Tasks is selected', () => {
    const select = vi.fn()
    const tasks = { selected: true, select, count: 0, content: null }
    const { rerender } = render(<BoardOf outside={rows} tasks={tasks} />)
    const orbit = screen.getByRole('button', { name: 'Managed by Orbit' })
    fireEvent.click(orbit)
    expect(orbit).toHaveAttribute('aria-pressed', 'true')
    const focus = { cardKey: rows[0]!.cardKey }
    rerender(<BoardOf outside={rows} tasks={tasks} focus={focus} />)
    expect(select).toHaveBeenCalledWith(false)
    expect(orbit).toHaveAttribute('aria-pressed', 'false')
    rerender(<BoardOf outside={rows} tasks={{ ...tasks, selected: false }} focus={focus} />)
    expect(within(previous()).getByRole('listitem', { name: 'Pricing archive' })).toHaveAttribute('data-flash')
  })

  it('reveals a previous card targeted while Tasks is selected', () => {
    const select = vi.fn()
    const tasks = { selected: true, select, count: 0, content: null }
    const focus = { cardKey: rows[0]!.cardKey }
    const { rerender } = render(<BoardOf outside={rows} tasks={tasks} focus={focus} />)
    expect(select).toHaveBeenCalledWith(false)
    rerender(<BoardOf outside={rows} tasks={{ ...tasks, selected: false }} focus={focus} />)
    expect(within(previous()).getByRole('listitem', { name: 'Pricing archive' })).toHaveAttribute('data-flash')
  })

  it('a board without a fold has no collapse control', () => {
    render(<BoardOf outside={rows} />)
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

  it("the fold holds while a session's thread is open and the board comes back", async () => {
    const bridge = createFixtureBridge({ outside: rows, settings: { 'ui.selected': 'board' } })
    render(<App bridge={bridge} />)
    fireEvent.click(await within(await screen.findByRole('region', { name: 'Previous work' })).findByRole('button', { name: 'Collapse Previous work' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Data migration' }))
    await screen.findByRole('heading', { name: 'Data migration' })
    const get = vi.spyOn(bridge.settings, 'get')
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    // Folded on the first frame back, with no fresh read.
    expect(within(await screen.findByRole('region', { name: 'Previous work' })).getByRole('button', { name: 'Expand Previous work' })).toBeInTheDocument()
    expect(get).not.toHaveBeenCalledWith('ui.board.previousCollapsed')
  })

  it('a collapse survives a restart: the app reopens the board with Previous work folded', async () => {
    const bridge = createFixtureBridge({ outside: rows, settings: { 'ui.selected': 'board' } })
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

  it('does not transfer focus on pointer clicks, even after a keyboard fold', async () => {
    const bridge = createFixtureBridge({ outside: rows, settings: { 'ui.selected': 'board' } })
    render(<App bridge={bridge} />)
    const button = (name: string) => screen.getByRole('button', { name })
    fireEvent.click(await screen.findByRole('button', { name: 'Collapse Previous work' }), { detail: 0 })
    expect(button('Expand Previous work')).toHaveFocus()
    for (const label of ['Tasks', 'Previous work']) {
      fireEvent.click(button(`Expand ${label}`), { detail: 1 })
      expect(button(`Collapse ${label}`)).not.toHaveFocus()
      fireEvent.click(button(`Collapse ${label}`), { detail: 1 })
      expect(button(`Expand ${label}`)).not.toHaveFocus()
    }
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

  it.each([
    ['Collapse Previous work', 'Expand Previous work'],
    ['Collapse Previous work', 'Expand Tasks'],
    ['Collapse Previous work', 'Elsewhere'],
    ['Expand Tasks', 'Show Tasks'],
  ] as const)('a failed %s preserves keyboard focus from %s', async (action, target) => {
    const expanding = action === 'Expand Tasks'
    const settings = memorySettings(expanding ? { 'ui.board.previousCollapsed': '1' } : {})
    let fail!: (error: Error) => void
    settings.set.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject }))
    const tasks = { selected: expanding, select: vi.fn(), count: 1, content: null }
    render(<><Folding settings={settings} tasks={tasks} /><button>Elsewhere</button></>)
    fireEvent.click(await screen.findByRole('button', { name: action }))
    expect(screen.getByRole('button', { name: expanding ? 'Collapse Tasks' : 'Expand Previous work' })).toHaveFocus()
    const focused = screen.getByRole('button', { name: target })
    focused.focus()
    fail(new Error('disk full'))
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full')
    const restored = screen.getByRole('button', { name: action })
    expect(restored).toBeInTheDocument()
    expect(target === 'Elsewhere' ? focused : restored).toHaveFocus()
  })
})

describe('Board card tools: pin and group', () => {
  afterEach(() => vi.useRealTimers())
  const NOW = Date.parse('2026-12-01T12:00:00Z')
  const at = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString()
  const session = (id: string, title: string, over: Partial<OutsideRow> = {}): OutsideRow =>
    outsideRow({ id, title, folder: '~/work/harbor', lastActivityAt: at(2), recordActivityAt: at(2), cardKey: `claude:${id}`, ...over })
  const ops: BoardLayout = { groups: [{ id: 'g', label: 'Ops' }], groupOf: { 'claude:a': 'g', 'claude:b': 'g' }, pinned: [] }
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

  it('ranks unread output by age across pins and dims only its fill, then returns a read pin to its compact row', () => {
    const pin = session('a', 'Saved', { recordActivityAt: at(15) })
    const newRow = session('b', 'New result', { recordActivityAt: at(1) })
    const earlier = session('c', 'Earlier result', { recordActivityAt: at(80) })
    const layout = { ...EMPTY_LAYOUT, pinned: [pin.cardKey] }
    const view = (row: OutsideRow, now = NOW) => <BoardOf now={now} outside={[row, newRow, earlier]} layout={layout} />
    const { rerender } = render(view(pin))
    const list = () => within(col('Recent · Idle')).getAllByRole('listitem')
    const titles = () => list().map(card => card.getAttribute('aria-label'))
    const fills = () => list().map(card => card.style.getPropertyValue('--unread-fill'))
    expect(titles()).toEqual(['New result', 'Saved', 'Earlier result'])
    expect(fills()).toEqual(['23%', '14%', '4%'])
    for (const card of list()) expect(card.className).not.toMatch(/fresh/)
    expect(col('Recent · Idle').querySelector('.lucide-circle-dot, .lucide-circle')).toBeNull()
    rerender(view(pin, NOW + 15 * 60_000))
    expect(fills()).toEqual(['14%', '9%', '4%'])
    rerender(view({ ...pin, recordActivityAt: at(0) }))
    expect(titles()).toEqual(['Saved', 'New result', 'Earlier result'])
    rerender(view({ ...pin, seenAt: at(0) }))
    expect(titles()).toEqual(['New result', 'Earlier result', 'Saved'])
    expect(fills()[2]).toBe('')
    const details = screen.getByRole('button', { name: 'Details for Saved' })
    expect(details).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(details)
    expect(within(list()[2]!).getByText(/15m ago/)).toBeVisible()
  })

  it('keeps unread side work visible and ages a group by its newest unread result, then reveals it on focus', () => {
    const rows = [session('a', 'Parent', { seenAt: at(0) }), session('b', 'Other', { seenAt: at(0) })]
    const side = session('child', 'Child', { parentId: 'a', recordActivityAt: at(30) })
    const board = (row: OutsideRow, focus?: BoardProps['focus']) =>
      <BoardOf now={NOW} outside={[...rows, row]} layout={ops} focus={focus} />
    const { rerender } = render(board(side))
    const group = () => screen.queryByRole('listitem', { name: 'Ops' })
    expect(group()!.style.getPropertyValue('--unread-fill')).toBe('9%')
    const read = { ...side, seenAt: at(0) }
    rerender(board(read))
    expect(group()).toBeNull()
    rerender(board(read, { cardKey: 'group:g' }))
    expect(group()).toHaveAttribute('data-flash')
    expect(group()!.style.getPropertyValue('--unread-fill')).toBe('')
  })

  it('does not render folded viewed cards when their rows change', () => {
    const shown = session('b', 'Unread')
    const read = session('c', 'Read', { seenAt: at(0) })
    const board = (row: OutsideRow) => <BoardOf now={NOW} outside={[shown, row]} />
    const { rerender } = render(board(read))
    const draws = vi.spyOn(cost, 'costLines')
    try {
      rerender(board({ ...read, title: 'Edited' }))
      expect(draws).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Viewed 1' }))
      expect(draws).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: 'Open Edited' })).toBeVisible()
    } finally {
      draws.mockRestore()
    }
  })

  it('keeps the pinned group disclosure focused as new output arrives and accepts a drop on Viewed', async () => {
    const a = actions()
    const layout = { ...ops, pinned: ['group:g'] }
    const board = (seenAt: string | null) => <BoardOf now={NOW} layout={layout} {...a} outside={[
      session('a', 'Alpha', { seenAt }), session('b', 'Beta', { seenAt: at(0) }), session('c', 'Read', { seenAt: at(0) }),
    ]} />
    const { rerender } = render(board(at(0)))
    const toggle = screen.getByRole('button', { name: '2 sessions' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    toggle.focus()
    rerender(board(null))
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    dragOnto(memberRow(screen.getByRole('listitem', { name: 'Alpha' })), screen.getByRole('button', { name: 'Viewed 1' }))
    await waitFor(() => expect(a.board.leave).toHaveBeenCalledWith('claude:a'))
  })

  it('keeps a closed pin quiet and folds its side list with the details', () => {
    const parent = session('a', 'Saved', { seenAt: at(0) })
    const side = session('s', 'Side', { parentId: 'a', seenAt: at(0) })
    const layout = { ...EMPTY_LAYOUT, pinned: [parent.cardKey] }
    const board = (now: number) => <BoardOf now={now} outside={[parent, side]} layout={layout} />
    const { rerender } = render(board(NOW))
    const details = screen.getByRole('button', { name: 'Details for Saved' })
    const draws = vi.spyOn(signals, 'CardSignals')
    try {
      rerender(board(NOW + 60_000))
      expect(draws).not.toHaveBeenCalled()
      fireEvent.click(details)
      expect(draws).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: '1 side session' }))
      expect(screen.getByRole('button', { name: 'Open Side' })).toBeVisible()
      fireEvent.click(details)
      expect(screen.queryByRole('button', { name: 'Open Side' })).toBeNull()
      fireEvent.click(details)
      expect(screen.getByRole('button', { name: 'Open Side' })).toBeVisible()
    } finally {
      draws.mockRestore()
    }
  })

  it('a viewed pin stays above the expanded Viewed list, its pin lit, newest first among the rest', () => {
    const rows = [session('new', 'Newest ask', { recordActivityAt: at(1) }), session('mid', 'Middle ask', { recordActivityAt: at(5) }), session('old', 'Pinned ask', { recordActivityAt: at(60) })].map(row => ({ ...row, seenAt: at(0) }))
    render(<BoardOf now={NOW} outside={rows} layout={{ ...EMPTY_LAYOUT, pinned: ['claude:old'] }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Viewed 2' }))
    const cards = within(col('Recent · Idle')).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))
    expect(cards).toEqual(['Pinned ask', 'Newest ask', 'Middle ask'])
    expect(screen.getByRole('button', { name: 'Unpin Pinned ask' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Pin Newest ask' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('a pinned card stays in Recent, idle for days or marked done, until it is unpinned', () => {
    const rows = [
      session('stale', 'Stale ask', { seenAt: at(0), lastActivityAt: at(3 * 24 * 60), recordActivityAt: at(3 * 24 * 60) }),
      session('done', 'Done ask', { recordActivityAt: at(5), markedDoneAt: at(1) }),
    ]
    const titles = (name: string) =>
      screen.queryByRole('region', { name }) ? within(col(name)).queryAllByRole('listitem').map((li) => li.getAttribute('aria-label')) : []
    const { rerender } = render(<BoardOf now={NOW} outside={rows} layout={{ ...EMPTY_LAYOUT, pinned: ['claude:stale', 'claude:done'] }} />)
    expect(titles('Recent · Idle').sort()).toEqual(['Done ask', 'Stale ask'])
    expect(titles('Previous work')).toEqual([])
    // Still marked done, and not highlighted as fresh though it was active minutes ago.
    const done = screen.getByRole('listitem', { name: 'Done ask' })
    const check = () => within(screen.getByRole('listitem', { name: 'Done ask' })).getByRole('button', { name: 'Mark Done ask done' })
    expect(check()).toHaveAttribute('aria-pressed', 'true')
    expect(done.className).not.toMatch(/fresh/)
    // Unmarking it leaves it where it is, so the tooltip says so.
    fireEvent.mouseEnter(check().parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Mark not done')
    fireEvent.mouseLeave(check().parentElement!)
    rerender(<BoardOf now={NOW} outside={rows} layout={EMPTY_LAYOUT} />)
    expect(titles('Previous work').sort()).toEqual(['Done ask', 'Stale ask'])
    expect(titles('Recent · Idle')).toEqual([])
    fireEvent.mouseEnter(check().parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Move back to recent work')
  })

  it('the pin calls pin with the card key: a session, a run, and a pinned group to unpin', async () => {
    const a = actions()
    render(
      <BoardOf
        now={NOW}
        outside={[session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma'), session('r', 'Run card', { kind: 'run', cardKey: 'run:r' })]}
        layout={{ ...ops, pinned: ['group:g'] }}
        {...a}
      />,
    )
    const pin = screen.getByRole('button', { name: 'Pin Gamma' })
    fireEvent.mouseEnter(pin.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent(/^Pin$/)
    fireEvent.click(pin)
    await waitFor(() => expect(a.board.pin).toHaveBeenCalledWith('claude:c', true))
    fireEvent.click(screen.getByRole('button', { name: 'Pin Run card' }))
    await waitFor(() => expect(a.board.pin).toHaveBeenCalledWith('run:r', true))
    fireEvent.click(screen.getByRole('button', { name: 'Unpin Ops' }))
    await waitFor(() => expect(a.board.pin).toHaveBeenCalledWith('group:g', false))
    // Members carry no pin: the group's covers them.
    expect(screen.queryByRole('button', { name: /^(Un)?[pP]in (Alpha|Beta)$/ })).not.toBeInTheDocument()
  })

  it('a group card shows its label, members and count in its most pressing member\'s column, rows folding away', () => {
    render(
      <BoardOf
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
    const { rerender } = render(<BoardOf now={NOW} outside={rows} {...a} />)
    dragOnto(screen.getByRole('listitem', { name: 'Alpha' }), screen.getByRole('listitem', { name: 'Beta' }))
    await waitFor(() => expect(a.board.group).toHaveBeenCalledWith(['claude:a', 'claude:b'], 'harbor'))
    // The group arrives with the layout's broadcast; its label field is open and focused.
    rerender(<BoardOf now={NOW} outside={rows} layout={{ groups: [{ id: 'g2', label: 'harbor' }], groupOf: { 'claude:a': 'g2', 'claude:b': 'g2' }, pinned: [] }} {...a} />)
    const field = await screen.findByRole('textbox', { name: 'Group name' })
    expect(field).toHaveValue('harbor')
    expect(field).toHaveFocus()
    // Typed over, then Escape: the default stays.
    fireEvent.change(field, { target: { value: 'Something else' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Group name' })).not.toBeInTheDocument()
    expect(a.board.rename).not.toHaveBeenCalled()
    // Sessions in different folders make a "New group".
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), screen.getByRole('listitem', { name: 'harbor' }))
    await waitFor(() => expect(a.board.join).toHaveBeenCalledWith('claude:c', 'g2'))
    cleanup()
    render(<BoardOf now={NOW} outside={rows} {...a} />)
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), screen.getByRole('listitem', { name: 'Alpha' }))
    await waitFor(() => expect(a.board.group).toHaveBeenLastCalledWith(['claude:c', 'claude:a'], 'New group'))
  })

  it('a session held over another lights it as the drop target; never itself', () => {
    render(<BoardOf now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} />)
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
    render(<BoardOf now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma')]} layout={ops} {...a} />)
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
    await waitFor(() => expect(a.board.group).toHaveBeenCalledWith(['claude:b', 'claude:c'], 'harbor'))
  })

  it("a working group times its working member's turn in place of its age; the member's row times it too", () => {
    clockAt(NOW)
    const step = { tool: { name: 'Bash', summary: 'pnpm test' }, text: null, startedAt: new Date(NOW - 75_000).toISOString() }
    const { rerender } = render(
      <BoardOf now={NOW} outside={[session('a', 'Alpha', { lastTurn: 'in_progress', step }), session('b', 'Beta')]} layout={ops} {...actions()} />,
    )
    const group = screen.getByRole('listitem', { name: 'Ops' })
    // The group's line and Alpha's row each time it; Beta's row keeps its age.
    expect(within(group).getAllByText('Working 1m 15s')).toHaveLength(2)
    expect(group).toHaveTextContent('Working 1m 15s, Bash pnpm test')
    expect(within(group).getByRole('listitem', { name: 'Beta' })).toHaveTextContent('2m ago')
    // Once the turn ends, the group goes back to its age.
    rerender(<BoardOf now={NOW} outside={[session('a', 'Alpha', { step }), session('b', 'Beta')]} layout={ops} {...actions()} />)
    expect(screen.getByRole('listitem', { name: 'Ops' })).not.toHaveTextContent('Working')
  })

  it("a group member working only through a side session times that session's turn, not its own stale one", () => {
    clockAt(NOW)
    const begun = (secsAgo: number) => new Date(NOW - secsAgo * 1000).toISOString()
    render(
      <BoardOf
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

  it('keeps links on the card and puts plugin actions in the menu of the exact session', () => {
    const plugin: InstalledPlugin = {
      manifest: sample as InstalledPlugin['manifest'],
      publisher: 'fixture', repository: 'fixture/shortcut', url: 'https://example.org',
      source: { repositoryId: '31', ownerId: '73', pluginId: sample.id },
      enabled: true, rollbackVersion: null, hasSavedConnectorData: true, approvalRevision: 'current',
    }
    const open = vi.fn()
    const follow = vi.fn()
    const source = pluginKey(plugin.source)
    const row = session('c', 'Gamma', { opensIn: null })
    const extensions = createSessionExtensions([plugin], [{
      kind: 'labels', source, approvalRevision: 'current', scope: { userId: 'user', workspaceId: 'workspace' }, workspaceSlug: null,
      labels: [{ cardKey: row.cardKey, text: 'ABC-21', reference: {
        id: 'item', key: 'ABC-21', status: 'Active', url: 'https://example.org/ABC-21', token: 'link', collapseLeadingKey: false,
      } }],
    }], open, follow)!
    const items = vi.spyOn(extensions, 'items')
    const outside = [row, session('a', 'Alpha'), session('k', 'Alpha side', { parentId: 'a' }), session('b', 'Beta')]
    const props = { now: NOW, outside, layout: ops, ...actions() }
    const view = render(<BoardOf {...props} sessionExtensions={extensions} />)
    expect(screen.queryByText('Open shortcut')).toBeNull()
    expect(items).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'ABC-21 · Active' }))
    expect(follow).toHaveBeenCalledExactlyOnceWith({ source, approvalRevision: 'current', cardKey: row.cardKey, token: 'link' })
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '+1 side session' }))
    for (const [title, id] of [['Gamma', 'c'], ['Alpha', 'a'], ['Alpha side', 'k']]) {
      fireEvent.click(screen.getByRole('button', { name: 'More actions for ' + title }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open shortcut' }))
      expect(open).toHaveBeenLastCalledWith(plugin, expect.objectContaining({ id }))
      expect(screen.queryByText('Open shortcut')).toBeNull()
    }
    expect(open).toHaveBeenCalledTimes(3)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Alpha' }))
    expect(screen.getByRole('menu')).toHaveFocus()
    view.rerender(<BoardOf {...props} />)
    expect(screen.getByRole('button', { name: 'More actions for Alpha' })).toHaveFocus()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByText('ABC-21 · Active')).toBeNull()
    // A run without a session ID loses its entire menu when the plugin goes away.
    const starting = [session('r', 'Starting', { kind: 'run', cardKey: 'run:r', opensIn: null })]
    view.rerender(<BoardOf {...props} outside={starting} sessionExtensions={extensions} />)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Starting' }))
    expect(screen.getByRole('menu')).toHaveFocus()
    view.rerender(<BoardOf {...props} outside={starting} />)
    expect(screen.getByRole('button', { name: 'Open Starting' })).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'More actions for Starting' })).toBeNull()
  })

  it('closes an open menu when the plugin behind a highlighted action changes', () => {
    const row = session('c', 'Gamma', { opensIn: null })
    const open = vi.fn()
    const extensions = (menuKey: string) => ({
      menuKey, items: () => [{ label: 'Link', onSelect: open }], labels: () => null,
    })
    const view = render(<BoardOf now={NOW} outside={[row]} sessionExtensions={extensions('first')} />)
    const trigger = screen.getByRole('button', { name: 'More actions for Gamma' })
    fireEvent.click(trigger)
    expect(screen.getByRole('menuitem', { name: 'Link' })).toBeVisible()
    view.rerender(<BoardOf now={NOW} outside={[row]} sessionExtensions={extensions('second')} />)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()
    expect(open).not.toHaveBeenCalled()
  })

  it("a group member's side sessions each have their own check, apart from the member's", async () => {
    const onSetRowDone = vi.fn(async () => {})
    render(
      <BoardOf
        now={NOW}
        outside={[session('a', 'Alpha'), session('k', 'Alpha side', { parentId: 'a', markedDoneAt: at(1) }), session('b', 'Beta')]}
        layout={ops}
        onSetRowDone={onSetRowDone}
        {...actions()}
      />,
    )
    const alpha = within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('listitem', { name: 'Alpha' })
    fireEvent.click(within(alpha).getByRole('button', { name: '+1 side session' }))
    const sides = within(within(alpha).getByRole('list', { name: 'Side sessions of Alpha' }))
    expect(within(alpha).getByRole('button', { name: 'Mark Alpha done' })).toHaveAttribute('aria-pressed', 'false')
    const sideCheck = sides.getByRole('button', { name: 'Mark Alpha side done' })
    expect(sideCheck).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(sideCheck)
    await waitFor(() => expect(onSetRowDone).toHaveBeenCalledTimes(1))
    expect(onSetRowDone).toHaveBeenCalledWith(expect.objectContaining({ id: 'k' }), false, expect.any(Function))
  })

  it('a failed drop says why over the columns', async () => {
    const a = actions()
    a.board.join.mockRejectedValueOnce(new Error('Placeholder failure'))
    render(<BoardOf now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma')]} layout={ops} {...a} />)
    dragOnto(screen.getByRole('listitem', { name: 'Gamma' }), screen.getByRole('listitem', { name: 'Ops' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Placeholder failure')
  })

  it('a member dropped on another group\'s card joins that group', async () => {
    const a = actions()
    const two: BoardLayout = { groups: [{ id: 'g', label: 'Ops' }, { id: 'h', label: 'Docs' }], groupOf: { 'claude:a': 'g', 'claude:b': 'g', 'claude:c': 'h', 'claude:d': 'h' }, pinned: [] }
    render(<BoardOf now={NOW} outside={['a', 'b', 'c', 'd'].map((id) => session(id, id.toUpperCase()))} layout={two} {...a} />)
    dragOnto(memberRow(within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('listitem', { name: 'A' })), screen.getByRole('listitem', { name: 'Docs' }))
    await waitFor(() => expect(a.board.join).toHaveBeenCalledWith('claude:a', 'h'))
    expect(a.board.leave).not.toHaveBeenCalled()
    expect(a.board.group).not.toHaveBeenCalled()
  })

  describe('a working column keeps its order as its sessions make tool calls', () => {
    const working = (id: string, title: string, minsAgo: number, over: Partial<OutsideRow> = {}) =>
      session(id, title, { lastTurn: 'in_progress', recordActivityAt: at(minsAgo), lastActivityAt: at(minsAgo), ...over })
    const titles = () => within(col('Working')).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))
    const board = (outside: OutsideRow[], order?: BoardOrder) => <BoardOf now={NOW} outside={outside} order={order} />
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
      const grouped = (outside: OutsideRow[]) => <BoardOf now={NOW} outside={outside} layout={ops} />
      const { rerender } = render(grouped(start))
      expect(rows()).toEqual(['Alpha', 'Beta', 'Gamma'])
      // Gamma makes a tool call: newest activity alone would put it first.
      rerender(grouped(gammaCalled))
      expect(rows()).toEqual(['Alpha', 'Beta', 'Gamma'])
      // Beta finishes and goes idle: it changed column, so it moves to the top.
      rerender(grouped([working('a', 'Alpha', 1), session('b', 'Beta'), working('c', 'Gamma', 0)]))
      expect(rows()).toEqual(['Beta', 'Alpha', 'Gamma'])
    })

    it("lets side sessions follow activity even while the parent holds its place", () => {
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
      // A tool call makes Three newest without changing its column.
      rerender(board(family(0)))
      expect(sides()).toEqual(['Three', 'One', 'Two'])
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
    const { rerender } = render(<BoardOf now={NOW} outside={rows} {...a} />)
    const alpha = screen.getByRole('listitem', { name: 'Alpha' })
    fireEvent.dragStart(alpha, { dataTransfer: dt() })
    // Alpha starts working mid-drag: its card remounts in Working, and its own dragend fires on the old, detached node.
    rerender(<BoardOf now={NOW} outside={[session('a', 'Alpha', { lastTurn: 'in_progress' }), rows[1]!]} {...a} />)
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
    render(<BoardOf now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} {...a} />)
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
    await waitFor(() => expect(a.board.group).toHaveBeenCalledWith(['claude:a', 'claude:b'], 'harbor'))
  })

  it('a drag that ends anywhere in the window lets go of the card', async () => {
    const a = actions()
    render(<BoardOf now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} {...a} />)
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
    const { rerender } = render(<BoardOf now={NOW} outside={rows} layout={ops} onOpenOutside={onOpenOutside} {...a} />)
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
    rerender(<BoardOf now={NOW} outside={rows.slice(0, 2)} layout={ops} onOpenOutside={onOpenOutside} {...a} />)
    const after = within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('listitem', { name: 'Alpha' })
    expect(within(after).queryByRole('button', { name: /side session/ })).not.toBeInTheDocument()
    expect(within(after).queryByRole('list', { name: 'Side sessions of Alpha' })).not.toBeInTheDocument()
  })

  it('clicking the label renames the group; ungroup and remove from group call their actions', async () => {
    const a = actions()
    render(<BoardOf now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} layout={ops} {...a} />)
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
    render(<BoardOf now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} layout={ops} {...a} />)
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
    render(<BoardOf now={NOW} outside={rows} layout={ops} />)
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    const members = within(screen.getByRole('listitem', { name: 'Ops' })).getByRole('list', { name: 'Sessions in Ops' })
    expect(within(members).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Alpha'])
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI only' }))
    expect(within(screen.getByRole('listitem', { name: 'Ops' })).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Beta'])
    cleanup()
    localStorage.clear()
    render(<BoardOf now={NOW} outside={[session('a', 'Alpha'), session('b', 'Beta')]} layout={ops} />)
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
    fireEvent.click(within(card).getByRole('button', { name: 'Review Approve the schema' }))
    fireEvent.click(within(screen.getByRole('listitem', { name: 'Solo ask' })).getByRole('button', { name: 'Open Solo ask' }))
    const group = within(col('Needs you')).getByRole('listitem', { name: 'Ops' })
    // The waiting line is the group's way in to the session that needs Chad.
    fireEvent.click(within(group).getByRole('button', { name: 'Waiting on you in Beta' }))
    expect(a.onViewSession.mock.calls.map(([row]) => row.id)).toEqual(['w', 'w', 'solo', 'b'])
  })
})

describe('Board card rename on the fixture bridge', () => {
  const TITLE = 'Pull the public pricing pages into a table'

  /** Clicks the card's Rename; returns the card and the field its title turned into. */
  const renameFrom = async () => {
    const card = await screen.findByRole('listitem', { name: TITLE })
    fireEvent.click(cardMenu(card).getByRole('menuitem', { name: 'Rename' }))
    expect(within(card).queryByRole('menu')).toBeNull()
    return { card, field: within(card).getByRole('textbox', { name: 'Session name' }) as HTMLInputElement }
  }

  it("the card's Rename opens its title as a field, selected; Enter renames the session and the card shows the name", async () => {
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
  const CHIPS = ['Approval', 'Question', 'Follow-up']
  /** The reason chips a card shows, by their words. */
  const chips = (card: HTMLElement) => CHIPS.filter((text) => within(card).queryAllByText(text, { exact: true }).length > 0)
  const needsYou = () => within(screen.getByRole('region', { name: 'Needs you' }))

  it('each session card in Needs you carries its one reason; a card in another column, or with no known reason, none', () => {
    render(
      <BoardOf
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
    expect(chips(needsYou().getByRole('listitem', { name: 'Which vendor next' }))).toEqual(['Follow-up'])
    expect(chips(needsYou().getByRole('listitem', { name: 'Desktop says waiting' }))).toEqual([])
    expect(chips(within(screen.getByRole('region', { name: 'Previous work' })).getByRole('listitem', { name: 'Left a day' }))).toEqual([])
    expect(chips(within(screen.getByRole('region', { name: 'Working' })).getByRole('listitem', { name: 'Still working' }))).toEqual([])
  })

  it("a group card approves the waiting side session's request without opening it", async () => {
    const layout: BoardLayout = { groups: [{ id: 'g', label: 'Ops' }], groupOf: { 'claude:a': 'g', 'claude:b': 'g' }, pinned: [] }
    const approval = { source: 'pending', id: 'plan' } as const
    const onApprove = vi.fn(async () => ({ ok: true as const }))
    const onViewSession = vi.fn()
    render(
      <BoardOf
        now={NOW}
        outside={[
          session('a', 'Alpha'),
          session('a1', 'Approve the plan', { parentId: 'a', needsYou: true, waitingReason: 'approval', approval }),
          session('b', 'Beta'),
        ]}
        layout={layout}
        onApprove={onApprove}
        onViewSession={onViewSession}
      />,
    )
    const group = needsYou().getByRole('listitem', { name: 'Ops' })
    expect(group).toHaveTextContent('Waiting on you in Approve the plan')
    const button = within(group).getByRole('button', { name: 'Approve? Approve the plan' })
    await act(async () => fireEvent.click(button))
    expect(onApprove).toHaveBeenCalledExactlyOnceWith(approval)
    expect(onViewSession).not.toHaveBeenCalled()
    expect(button).toBeDisabled()
  })

  it('the sample board shows a card for each reason in Needs you, and none elsewhere', async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    const column = await screen.findByRole('region', { name: 'Needs you' })
    const group = await within(column).findByRole('listitem', { name: 'Orbit UI' })
    expect(chips(group)).toEqual(['Follow-up'])
    expect(chips(within(column).getByRole('listitem', { name: 'Draft the pushback email on the renewal notice' }))).toEqual(['Question'])
    expect(within(column).getAllByRole('button', { name: /^Approve\?/ }).length).toBeGreaterThan(0)
    for (const name of ['Previous work', 'Recent · Idle', 'Working']) expect(chips(screen.getByRole('region', { name }))).toEqual([])
  })

  it("a Home card's approval keeps its one-line Approve button: the call's arguments show only in its session", async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    const column = await screen.findByRole('region', { name: 'Needs you' })
    const buttons = await within(column).findAllByRole('button', { name: /^Approve\?/ })
    expect(buttons.length).toBeGreaterThan(1)
    for (const button of buttons) expect(button).toHaveTextContent(/^Approve\?$/)
    // The sample's Bash and Edit approvals carry a command, an Edit's old and new text and replace_all: none is on Home.
    for (const text of ['git push -u origin', 'old_string', 'No changes yet', 'Cap drops from 12', 'replace_all']) {
      expect(column).not.toHaveTextContent(text)
    }
  })
})
