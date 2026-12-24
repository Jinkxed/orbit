import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { NavTabs } from '../../src/renderer/tabs/NavTabs'
import { clampRailWidth, RAIL_DEFAULT, RAIL_ICONS, RAIL_MAX, RAIL_MIN, RAIL_STEP, railAt } from '../../src/renderer/tabs/railSize'
import { BOARD } from '../../src/renderer/views'
import type { NavLabels } from '../../src/renderer/views'
import type { LinearTicket } from '../../src/shared/tickets'
import type { BoardLayout, OutsideRow } from '../../src/shared/types'
import { outsideRow } from './helpers'
import { tooltipOf } from './tooltip'
import { openSettingsSection } from './settingsPage'

const NOW = Date.now()
const at = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString()
const session = (id: string, title: string, over: Partial<OutsideRow> = {}): OutsideRow =>
  outsideRow({ id, title, folder: '~/work/harbor', lastActivityAt: at(2), recordActivityAt: at(2), seenAt: at(0), cardKey: `claude:${id}`, ...over })

const ticket: LinearTicket = { id: 'DEMO-4007', title: 'Vendor review', description: null, url: null, status: null, statusType: 'started', updatedAt: null }
const outside = [
  session('s1', 'Vendor review', { tickets: [ticket] }),
  session('s2', 'Release notes'),
  session('s2c', 'Changelog wording', { parentId: 's2', tickets: [{ ...ticket, id: 'DEMO-4008' }] }),
  session('s3', 'Pricing tiers'),
  session('s4', 'Discount rules'),
]
/** A group of two sessions labeled Pricing model, pinned after the Vendor review session. */
const pinnedBoard: BoardLayout = {
  groups: [{ id: 'pricing', label: 'Pricing model' }],
  groupOf: { 'claude:s3': 'pricing', 'claude:s4': 'pricing' },
  pinned: ['claude:s1', 'group:pricing'],
}

const rail = () => screen.getByRole('navigation', { name: 'Main navigation' })
const edge = () => screen.getByRole('separator', { name: 'Resize left nav' })
const tabsIn = (name: string) => within(screen.getByRole('tablist', { name })).getAllByRole('tab')
/** A pointer event on the rail's edge: jsdom has no PointerEvent, and its stand-in would drop the position. */
const onEdge = (type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture', clientX = 0, pointerId = 1) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX })
  Object.defineProperty(event, 'pointerId', { value: pointerId })
  fireEvent(edge(), event)
}
/** Presses the rail's edge and moves it `dx` px, still held. */
const dragEdge = (dx: number) => {
  onEdge('pointerdown', 500)
  onEdge('pointermove', 500 + dx)
}

// jsdom has no pointer capture.
beforeEach(() => {
  HTMLElement.prototype.setPointerCapture = vi.fn()
})
afterEach(() => {
  delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture
})

describe('railAt and clampRailWidth', () => {
  it('keeps a named width within its range and folds past halfway to the icon rail', () => {
    expect(clampRailWidth(RAIL_MIN - 1)).toBe(RAIL_MIN)
    expect(clampRailWidth(RAIL_MAX + 50)).toBe(RAIL_MAX)
    expect(clampRailWidth(300.4)).toBe(300)
    expect(clampRailWidth(Number.NaN)).toBe(RAIL_DEFAULT)
    const half = (RAIL_ICONS + RAIL_MIN) / 2
    expect(railAt(half)).toBe(RAIL_MIN)
    expect(railAt(half - 1)).toBeNull()
    expect(railAt(RAIL_ICONS)).toBeNull()
    expect(railAt(300)).toBe(300)
    expect(railAt(900)).toBe(RAIL_MAX)
  })
})

describe('Top nav icons in the pinned row', () => {
  it.each(['top', 'left'] as const)('pins and related sessions keep their titles when navigation uses icons (%s)', async (layout) => {
    const bridge = createFixtureBridge({
      outside,
      board: pinnedBoard,
      settings: { 'ui.layout': layout, 'ui.topLabels': 'icons', 'ui.selected': 'session:outside:s2' },
    })
    render(<App bridge={bridge} />)
    const panel = await screen.findByRole('complementary', { name: 'Side sessions' })
    expect(within(panel).getByText('Changelog wording')).toBeVisible()
    expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('Release notes')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Pins' }))
    const tabs = tabsIn('Pinned')
    expect(tabs.map((tab) => tab.title)).toEqual(['Vendor review', 'Pricing model'])
    for (const tab of tabs) {
      expect(tab.querySelector('svg')).not.toBeNull()
      expect(within(tab).getByText(tab.title)).toBeVisible()
    }
  })

  it('text (the default) shows each pinned title', async () => {
    const bridge = createFixtureBridge({ outside, board: { groups: [], groupOf: {}, pinned: ['claude:s1'] }, settings: { 'ui.layout': 'top' } })
    render(<App bridge={bridge} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pins' }))
    const tab = await waitFor(() => tabsIn('Pinned')[0])
    expect(within(tab).getByText('Vendor review').className).not.toMatch(/hidden/)
    expect(within(tab).getByText('DEMO-4007').className).not.toMatch(/hidden/)
  })
})

/** The rail as the shell holds it: its labels and width are state the rail's controls change. */
function Rail({ initial = 'text', width: initialWidth = RAIL_DEFAULT, onWidth = () => {}, onLabels = () => {}, layout = 'left' }: {
  layout?: 'top' | 'left'
  initial?: NavLabels
  width?: number
  onWidth?(width: number): void
  onLabels?(labels: NavLabels): void
}) {
  const [labels, setLabels] = useState<NavLabels>(initial)
  const [width, setWidth] = useState(initialWidth)
  return (
    <NavTabs
      view={BOARD}
      layout={layout}
      labels={labels}
      railWidth={width}
      onRailWidth={(w) => {
        onWidth(w)
        setWidth(w)
      }}
      onRailLabels={(l) => {
        onLabels(l)
        setLabels(l)
      }}
      onSelect={() => {}}
    />
  )
}

describe('The left rail', () => {
  it('is as wide as it is kept, and dragging its edge shows the width as it moves and saves it once let go', () => {
    const onWidth = vi.fn()
    render(<Rail width={260} onWidth={onWidth} />)
    expect(rail()).toHaveStyle({ width: '260px' })
    // A focusable vertical splitter, its value the rail's width between the icon rail and the widest.
    expect(edge()).toHaveAttribute('aria-orientation', 'vertical')
    expect(edge()).toHaveAttribute('tabindex', '0')
    expect(edge()).toHaveAttribute('aria-valuemin', String(RAIL_ICONS))
    expect(edge()).toHaveAttribute('aria-valuemax', String(RAIL_MAX))
    expect(edge()).toHaveAttribute('aria-valuenow', '260')
    dragEdge(60)
    expect(edge()).toHaveFocus()
    expect(rail()).toHaveStyle({ width: '320px' })
    expect(onWidth).not.toHaveBeenCalled()
    onEdge('pointerup')
    expect(onWidth).toHaveBeenCalledExactlyOnceWith(320)
    expect(rail()).toHaveStyle({ width: '320px' })
  })

  it('only the pointer holding the splitter can move or finish the drag', () => {
    const onWidth = vi.fn()
    render(<Rail width={260} onWidth={onWidth} />)
    dragEdge(60)
    onEdge('pointerdown', 530, 2)
    onEdge('pointermove', 540, 2)
    onEdge('pointerup', 540, 2)
    expect(rail()).toHaveStyle({ width: '320px' })
    expect(onWidth).not.toHaveBeenCalled()
    onEdge('pointerup', 560)
    expect(onWidth).toHaveBeenCalledExactlyOnceWith(320)
  })

  it('stops at its widest and narrowest named widths', () => {
    const onWidth = vi.fn()
    render(<Rail onWidth={onWidth} />)
    dragEdge(1000)
    onEdge('pointerup')
    expect(onWidth).toHaveBeenLastCalledWith(RAIL_MAX)
    dragEdge(RAIL_MIN - RAIL_MAX - 5)
    onEdge('pointerup')
    expect(onWidth).toHaveBeenLastCalledWith(RAIL_MIN)
  })

  it('folds to its icons when the edge is pulled far enough in, keeping its width for later', async () => {
    const onWidth = vi.fn()
    const onLabels = vi.fn()
    render(<Rail width={300} onWidth={onWidth} onLabels={onLabels} />)
    dragEdge(-250)
    // Shown folded while dragging, nothing saved yet.
    expect(rail()).toHaveAttribute('data-labels', 'icons')
    expect(onLabels).not.toHaveBeenCalled()
    onEdge('pointerup')
    expect(onLabels).toHaveBeenCalledExactlyOnceWith('icons')
    expect(onWidth).not.toHaveBeenCalled()
    // As narrow as the icon rail, not left at the width it had.
    expect(rail()).toHaveStyle({ width: `${RAIL_ICONS}px` })
    expect(tooltipOf(within(rail()).getByRole('tab', { name: 'Home' }))).toBe('Home')

    // Unfolding from the button brings back the width it had.
    fireEvent.click(screen.getByRole('button', { name: 'Expand left nav' }))
    expect(onLabels).toHaveBeenLastCalledWith('text')
    expect(rail()).toHaveAttribute('data-labels', 'text')
    expect(rail()).toHaveStyle({ width: '300px' })
  })

  it('a folded rail pulled out unfolds at the dragged width', () => {
    const onWidth = vi.fn()
    const onLabels = vi.fn()
    render(<Rail initial="icons" width={300} onWidth={onWidth} onLabels={onLabels} />)
    expect(edge()).toHaveAttribute('aria-valuenow', String(RAIL_ICONS))
    dragEdge(140)
    expect(rail()).toHaveAttribute('data-labels', 'text')
    onEdge('pointerup')
    expect(onWidth).toHaveBeenCalledExactlyOnceWith(RAIL_ICONS + 140)
    expect(onLabels).toHaveBeenCalledExactlyOnceWith('text')
  })

  it('a press let go without moving, or a cancelled drag, changes nothing', () => {
    const onWidth = vi.fn()
    const onLabels = vi.fn()
    render(<Rail width={300} onWidth={onWidth} onLabels={onLabels} />)
    onEdge('pointerdown', 500)
    onEdge('pointerup')
    dragEdge(-250)
    onEdge('pointercancel')
    expect(rail()).toHaveAttribute('data-labels', 'text')
    expect(rail()).toHaveStyle({ width: '300px' })
    expect(onWidth).not.toHaveBeenCalled()
    expect(onLabels).not.toHaveBeenCalled()
  })

  it('a drag whose pointer capture is lost with no pointerup ends there: later moves over the edge resize nothing', () => {
    const onWidth = vi.fn()
    render(<Rail width={300} onWidth={onWidth} />)
    dragEdge(40)
    expect(rail()).toHaveStyle({ width: '340px' })
    onEdge('lostpointercapture')
    // Back as it was, and a hover with no button held is no drag.
    expect(rail()).toHaveStyle({ width: '300px' })
    onEdge('pointermove', 600)
    onEdge('pointerup')
    expect(rail()).toHaveStyle({ width: '300px' })
    expect(onWidth).not.toHaveBeenCalled()
  })

  it('Home folds it and End widens it all the way, as a splitter\'s ends', () => {
    const onWidth = vi.fn()
    const onLabels = vi.fn()
    render(<Rail width={300} onWidth={onWidth} onLabels={onLabels} />)
    fireEvent.keyDown(edge(), { key: 'End' })
    expect(onWidth).toHaveBeenLastCalledWith(RAIL_MAX)
    fireEvent.keyDown(edge(), { key: 'Home' })
    expect(onLabels).toHaveBeenLastCalledWith('icons')
    // From folded, End unfolds it at its widest.
    fireEvent.keyDown(edge(), { key: 'End' })
    expect(onLabels).toHaveBeenLastCalledWith('text')
    expect(rail()).toHaveStyle({ width: `${RAIL_MAX}px` })
  })

  it('the fold button collapses it to icons, as Previous work folds', () => {
    const onLabels = vi.fn()
    render(<Rail onLabels={onLabels} />)
    const collapse = screen.getByRole('button', { name: 'Collapse left nav' })
    expect(collapse).toHaveAttribute('aria-expanded', 'true')
    expect(tooltipOf(collapse)).toBe('Collapse left nav')
    fireEvent.click(collapse)
    expect(onLabels).toHaveBeenCalledExactlyOnceWith('icons')
    expect(rail()).toHaveAttribute('data-labels', 'icons')
    expect(screen.getByRole('button', { name: 'Expand left nav' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('from the keyboard, the arrows step its width and fold at the narrow end; Enter folds and unfolds', () => {
    const onWidth = vi.fn()
    const onLabels = vi.fn()
    render(<Rail width={RAIL_MIN + RAIL_STEP} onWidth={onWidth} onLabels={onLabels} />)
    fireEvent.keyDown(edge(), { key: 'ArrowRight' })
    expect(onWidth).toHaveBeenLastCalledWith(RAIL_MIN + 2 * RAIL_STEP)
    fireEvent.keyDown(edge(), { key: 'ArrowLeft' })
    fireEvent.keyDown(edge(), { key: 'ArrowLeft' })
    expect(onWidth).toHaveBeenLastCalledWith(RAIL_MIN)
    expect(onLabels).not.toHaveBeenCalled()
    fireEvent.keyDown(edge(), { key: 'ArrowLeft' })
    expect(onLabels).toHaveBeenLastCalledWith('icons')
    fireEvent.keyDown(edge(), { key: 'Enter' })
    expect(onLabels).toHaveBeenLastCalledWith('text')
    expect(rail()).toHaveStyle({ width: `${RAIL_MIN}px` })
    fireEvent.keyDown(edge(), { key: 'Enter' })
    expect(onLabels).toHaveBeenLastCalledWith('icons')
  })

  it('a rail gone mid-drag leaves no fold preview on the top strip that replaces it', () => {
    const { rerender } = render(<Rail width={300} />)
    dragEdge(-250)
    expect(rail()).toHaveAttribute('data-labels', 'icons')
    rerender(<Rail width={300} layout="top" />)
    // Top's labels are its own: names, no tooltips.
    expect(tooltipOf(screen.getByRole('tab', { name: 'Home' }))).toBeNull()
    expect(screen.getByRole('tablist', { name: 'Navigation' }).closest('[data-labels]')).toHaveAttribute('data-labels', 'text')
  })

  it('without the shell\'s handlers it has no fold button and no edge', () => {
    render(<NavTabs view={BOARD} layout="left" onSelect={() => {}} />)
    expect(screen.queryByRole('separator')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /left nav/ })).not.toBeInTheDocument()
  })
})

describe('The left rail in the app', () => {
  it('uses the compact default without saving a custom width', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'left' } })
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('navigation', { name: 'Main navigation' })).toHaveStyle({ width: '184px' })
    expect(await bridge.settings.get('ui.railWidth')).toBeNull()
  })

  it('its width and fold are saved and come back after a restart', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'left', 'ui.railWidth': '290' } })
    const first = render(<App bridge={bridge} />)
    await waitFor(() => expect(rail()).toHaveStyle({ width: '290px' }))
    dragEdge(30)
    onEdge('pointerup')
    await waitFor(async () => expect(await bridge.settings.get('ui.railWidth')).toBe('320'))
    fireEvent.click(screen.getByRole('button', { name: 'Collapse left nav' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.railLabels')).toBe('icons'))

    first.unmount()
    render(<App bridge={bridge} />)
    await waitFor(() => expect(rail()).toHaveAttribute('data-labels', 'icons'))
    fireEvent.click(screen.getByRole('button', { name: 'Expand left nav' }))
    await waitFor(() => expect(rail()).toHaveStyle({ width: '320px' }))
  })

  it('a stored width out of range is kept within it', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'left', 'ui.railWidth': '9000' } })
    render(<App bridge={bridge} />)
    await waitFor(() => expect(rail()).toHaveStyle({ width: `${RAIL_MAX}px` }))
  })

  it('a fold that cannot be saved puts the rail back and says why on the error line', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'left' } })
    const set = bridge.settings.set.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'set').mockImplementation((k, value) => (k === 'ui.railLabels' ? Promise.reject(new Error('disk full')) : set(k, value)))
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Collapse left nav' }))
    expect(await screen.findByText('Not saved: disk full')).toBeInTheDocument()
    expect(rail()).toHaveAttribute('data-labels', 'text')
  })

  it('a width that cannot be saved puts the rail back at its stored width and says why on the error line', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'left', 'ui.railWidth': '290' } })
    const set = bridge.settings.set.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'set').mockImplementation((k, value) => (k === 'ui.railWidth' ? Promise.reject(new Error('disk full')) : set(k, value)))
    render(<App bridge={bridge} />)
    await waitFor(() => expect(rail()).toHaveStyle({ width: '290px' }))
    dragEdge(60)
    onEdge('pointerup')
    expect(await screen.findByText('Not saved: disk full')).toBeInTheDocument()
    expect(rail()).toHaveStyle({ width: '290px' })
    expect(await bridge.settings.get('ui.railWidth')).toBe('290')
  })

  it('a Left nav pick in Settings that cannot be saved says why on the error line and leaves the rail as it was', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'left' } })
    const set = bridge.settings.set.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'set').mockImplementation((k, value) => (k === 'ui.railLabels' ? Promise.reject(new Error('disk full')) : set(k, value)))
    render(<App bridge={bridge} />)
    // The stored layout and view are in before Settings opens, so their arrival does not close it.
    await screen.findByRole('navigation', { name: 'Main navigation' })
    const toggles = within(within(await openSettingsSection('General')).getByRole('radiogroup', { name: 'Left nav labels' }))
    fireEvent.click(toggles.getByRole('radio', { name: 'Icons' }))
    expect(await screen.findByText('Not saved: disk full')).toBeInTheDocument()
    expect(toggles.getByRole('radio', { name: 'Text' })).toHaveAttribute('aria-checked', 'true')
    expect(rail()).toHaveAttribute('data-labels', 'text')
  })

  it('in the top layout, a Left nav pick in Settings that cannot be saved still says why', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'top', 'ui.selected': 'agents' } })
    const set = bridge.settings.set.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'set').mockImplementation((k, value) => (k === 'ui.railLabels' ? Promise.reject(new Error('disk full')) : set(k, value)))
    render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true'))
    const toggles = within(within(await openSettingsSection('General')).getByRole('radiogroup', { name: 'Left nav labels' }))
    fireEvent.click(toggles.getByRole('radio', { name: 'Icons' }))
    expect(await screen.findByText('Not saved: disk full')).toBeInTheDocument()
    expect(toggles.getByRole('radio', { name: 'Text' })).toHaveAttribute('aria-checked', 'true')
  })

  it('in the left layout, a rail setting that cannot be read says so, and an unreadable width is the default', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'left', 'ui.railWidth': 'wide' } })
    const get = bridge.settings.get.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'get').mockImplementation((k) => (k === 'ui.railLabels' ? Promise.reject(new Error('locked')) : get(k)))
    render(<App bridge={bridge} />)
    expect(await screen.findByText('Could not read: locked')).toBeInTheDocument()
    expect(rail()).toHaveStyle({ width: `${RAIL_DEFAULT}px` })
    expect(rail()).toHaveAttribute('data-labels', 'text')
  })

  it('in the top layout, where no rail shows, a rail setting that cannot be read raises nothing', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': 'top' } })
    const get = bridge.settings.get.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'get').mockImplementation((k) => (k === 'ui.railLabels' || k === 'ui.railWidth' ? Promise.reject(new Error('locked')) : get(k)))
    render(<App bridge={bridge} />)
    await screen.findByRole('tab', { name: 'Home' })
    await waitFor(() => expect(screen.getByRole('tablist', { name: 'Navigation' })).toHaveAttribute('aria-orientation', 'horizontal'))
    expect(screen.queryByText(/Could not read/)).not.toBeInTheDocument()
  })

  it('the one labels choice both navs shared before stands for each until that one is picked', async () => {
    const bridge = createFixtureBridge({
      outside,
      board: { groups: [], groupOf: {}, pinned: ['claude:s1'] },
      settings: { 'ui.layout': 'left', 'ui.navLabels': 'icons' },
    })
    render(<App bridge={bridge} />)
    await waitFor(() => expect(rail()).toHaveAttribute('data-labels', 'icons'))
    fireEvent.click(screen.getByRole('button', { name: 'Pins' }))
    expect(within(tabsIn('Pinned')[0]).getByText('Vendor review').className).not.toMatch(/hidden/)
    // Picking Top nav's own choice changes only the top.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Top nav labels' })).getByRole('radio', { name: 'Text' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.topLabels')).toBe('text'))
    expect(rail()).toHaveAttribute('data-labels', 'icons')
  })
})
