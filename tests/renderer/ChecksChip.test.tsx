import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardChecks, ChecksChip } from '../../src/renderer/board/ChecksChip'

const CHECKS = [
  { id: 'c1', text: 'After the update, open Vale on iOS' },
  { id: 'c2', text: 'Try the export again' },
]

const noop = () => {}

describe('ChecksChip', () => {
  afterEach(() => vi.useRealTimers())

  it('shows a count, and each check on hover', () => {
    vi.useFakeTimers()
    render(<ChecksChip checks={CHECKS} onClose={noop} onDismiss={noop} />)
    const chip = screen.getByRole('button', { name: '2 checks' })
    expect(chip).toHaveTextContent('2 checks')
    fireEvent.mouseEnter(chip.parentElement!)
    // The list waits a beat, so passing over the chip does not flash it.
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    act(() => vi.advanceTimersByTime(300))
    const rows = within(screen.getByRole('tooltip')).getAllByRole('listitem')
    expect(rows.map((r) => r.textContent)).toEqual(['After the update, open Vale on iOS', 'Try the export again'])
  })

  it('says "1 check" for one', () => {
    render(<ChecksChip checks={[CHECKS[0]!]} onClose={noop} onDismiss={noop} />)
    expect(screen.getByRole('button', { name: '1 check' })).toHaveTextContent('1 check')
  })

  it('opens a menu with one row per check, its tick closing that check and its cross dismissing it, each then closing the menu', () => {
    const onClose = vi.fn()
    const onDismiss = vi.fn()
    render(<ChecksChip checks={CHECKS} onClose={onClose} onDismiss={onDismiss} />)
    fireEvent.click(screen.getByRole('button', { name: '2 checks' }))
    const rows = within(screen.getByRole('list', { name: 'Checks' })).getAllByRole('listitem')
    expect(rows.map((r) => r.textContent)).toEqual(['After the update, open Vale on iOS', 'Try the export again'])
    fireEvent.click(screen.getByRole('button', { name: 'Close Try the export again' }))
    expect(onClose).toHaveBeenCalledExactlyOnceWith('c2')
    expect(screen.queryByRole('list', { name: 'Checks' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '2 checks' }))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss After the update, open Vale on iOS' }))
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith('c1')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('list', { name: 'Checks' })).toBeNull()
  })

  it('closes its menu on Escape', () => {
    render(<ChecksChip checks={CHECKS} onClose={noop} onDismiss={noop} />)
    fireEvent.click(screen.getByRole('button', { name: '2 checks' }))
    fireEvent.keyDown(screen.getByRole('list', { name: 'Checks' }), { key: 'Escape' })
    expect(screen.queryByRole('list', { name: 'Checks' })).toBeNull()
  })

  it('compact shows only the count, keeping the full name for screen readers', () => {
    render(<ChecksChip compact checks={CHECKS} onClose={noop} onDismiss={noop} />)
    const chip = screen.getByRole('button', { name: '2 checks' })
    expect(chip.textContent).toBe('2')
  })

  it('renders nothing for no checks', () => {
    const { container, rerender } = render(<ChecksChip checks={[]} onClose={noop} onDismiss={noop} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<ChecksChip onClose={noop} onDismiss={noop} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('CardChecks', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('closes or dismisses through the bridge, and shows why by the chip when that fails', async () => {
    const close = vi.fn((id: string, _kind: 'closed' | 'dismissed') =>
      id === 'c2' ? Promise.reject(new Error('Unknown todo c2')) : Promise.resolve(true),
    )
    vi.stubGlobal('orbit', { ...window.orbit, todos: { ...window.orbit?.todos, close } })
    render(<CardChecks checks={CHECKS} />)

    fireEvent.click(screen.getByRole('button', { name: '2 checks' }))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss After the update, open Vale on iOS' }))
    await waitFor(() => expect(close).toHaveBeenCalledWith('c1', 'dismissed'))
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '2 checks' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close Try the export again' }))
    expect(close).toHaveBeenLastCalledWith('c2', 'closed')
    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown todo c2')
  })
})
