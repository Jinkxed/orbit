import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ComposerMarkdown } from '../../src/renderer/composer/composerMarkdown'
import { ComposerDecorations } from '../../src/renderer/composer/ComposerDecorations'
import { Covered } from '../../src/renderer/state/covered'
import { SessionLinkCheck, SessionNames } from '../../src/renderer/sessionNames'
import { InlineOrbitLink } from '../../src/renderer/links/InlineOrbitLink'
import * as urls from '../../src/shared/orbitLinks'
import { UserText } from '../../src/renderer/thread/ThreadView'

it('leaves the surrounding prompt and fenced examples literal', () => {
  const { container } = render(<UserText text={'  **Check** [my report](orbit://site/report).\n```\norbit://task/example\n```'} />)
  expect(screen.getByRole('link', { name: 'my report' })).toHaveAttribute('href', 'orbit://site/report')
  expect(container.textContent).toBe('  **Check** my report.\n```\norbit://task/example\n```')
})

it('keeps a split label as one destination and preserves nearby punctuation', () => {
  const { container } = render(<UserText text={'[See orbit://task/old\nfor context](orbit://task/new) and “orbit://site/brief”'} />)
  expect(screen.getAllByRole('link').map(a => a.getAttribute('href'))).toEqual(['orbit://task/new', 'orbit://site/brief'])
  expect(container.textContent).toBe('See orbit://task/old for context and “orbit://site/brief”')
})

it('avoids non-session renders on session renames and defers covered session misses', async () => {
  const target = vi.spyOn(urls, 'desktopTarget')
  const check = vi.fn(async () => false)
  const links = <><InlineOrbitLink href="orbit://task/one" /><InlineOrbitLink href="orbit://session/codex/two" /></>
  const names = (covered: boolean) => (
    <Covered.Provider value={covered}>
      <SessionLinkCheck.Provider value={check}>
        <SessionNames.Provider value={() => null}>{links}</SessionNames.Provider>
      </SessionLinkCheck.Provider>
    </Covered.Provider>
  )
  try {
    const view = render(names(true))
    target.mockClear()
    view.rerender(names(true))
    expect(target).not.toHaveBeenCalledWith('orbit://task/one')
    expect(check).not.toHaveBeenCalled()
    await act(async () => view.rerender(names(false)))
    view.rerender(names(true))
    await act(async () => view.rerender(names(false)))
    expect(check).toHaveBeenCalledExactlyOnceWith('orbit://session/codex/two')
  } finally {
    target.mockRestore()
  }
})

it('retries a failed lookup once when the thread returns', async () => {
  const check = vi.fn(async () => true).mockRejectedValueOnce(new Error('offline'))
  const message = (covered: boolean) => (
    <Covered.Provider value={covered}>
      <SessionLinkCheck.Provider value={check}>
        <InlineOrbitLink href="orbit://session/codex/retry" />
      </SessionLinkCheck.Provider>
    </Covered.Provider>
  )
  const view = render(message(false))
  await act(async () => {})
  expect(screen.queryByRole('link')).toBeNull()
  view.rerender(message(true))
  await act(async () => view.rerender(message(false)))
  expect(check).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('link')).toHaveAttribute('href', 'orbit://session/codex/retry')
})

it.each([' ', '\n'])('measures only visible wrapped tokens separated by %j and disables stale previews', separator => {
  vi.useFakeTimers()
  const box = document.createElement('textarea')
  const row = 'orbit://task/row-0000'
  box.value = Array.from({ length: 2000 }, (_, i) => row.slice(0, -4) + String(i).padStart(4, '0')).join(separator)
  box.style.lineHeight = '20px'
  Object.defineProperty(box, 'clientWidth', { value: 160 })
  box.getBoundingClientRect = () => new DOMRect(0, 0, 160, 80)
  const reads = vi.fn()
  const disconnect = vi.fn()
  const createValueRange = vi.fn((start: number, end: number) => {
    const top = Math.floor(start / (row.length + 1)) * 40 - box.scrollTop
    return {
      getBoundingClientRect: () => new DOMRect(0, top, 10, 20),
      getClientRects: () => {
        reads(start, end)
        return [new DOMRect(0, top, 155, 20), new DOMRect(0, top + 20, 35, 20)]
      },
      disconnect,
    }
  })
  Object.assign(box, { createValueRange })
  const boxRef = { current: box }
  const markdown = new ComposerMarkdown()
  const editor = () => <ComposerDecorations boxRef={boxRef} text={box.value} markdown={markdown} />
  const view = render(editor())
  try {
    act(() => vi.advanceTimersByTime(50))
    expect(reads.mock.calls).toEqual([[0, row.length], [row.length + 1, 2 * row.length + 1]])
    expect(view.container.querySelectorAll('[aria-hidden] > span')).toHaveLength(4)
    expect(screen.getAllByRole('link')).toHaveLength(2)
    box.scrollTop = 40000
    fireEvent.scroll(box)
    act(() => vi.advanceTimersByTime(50))
    expect(reads).toHaveBeenCalledTimes(4)
    expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', 'orbit://task/row-1000')
    expect(disconnect).toHaveBeenCalledTimes(createValueRange.mock.calls.length)
    expect(createValueRange.mock.calls.length).toBeLessThan(50) // Two binary seeks and the four visible tokens.
    box.value = 'replacement'
    view.rerender(editor())
    expect(view.container.querySelector('[inert] a')).not.toBeNull()
    act(() => vi.advanceTimersByTime(50))
    expect(screen.queryByRole('link')).toBeNull()
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

it('requests rectangles for the visible part of a single long label', () => {
  vi.useFakeTimers()
  const box = document.createElement('textarea')
  box.value = '[' + 'x'.repeat(20_000) + '](orbit://task/demo)'
  box.style.lineHeight = '20px'
  Object.defineProperty(box, 'clientWidth', { value: 160 })
  box.getBoundingClientRect = () => new DOMRect(0, 0, 160, 80)
  const ranges = vi.fn()
  const createValueRange = vi.fn((start: number, end: number) => ({
    getBoundingClientRect: () => new DOMRect(0, Math.floor(start / 20) * 20 - 10000, 8, 20),
    getClientRects: () => {
      ranges(start, end)
      return [new DOMRect(0, 0, 160, 20)]
    },
    disconnect() {},
  }))
  Object.assign(box, { createValueRange })
  const view = render(<ComposerDecorations boxRef={{ current: box }} text={box.value} markdown={new ComposerMarkdown()} />)
  try {
    act(() => vi.advanceTimersByTime(50))
    expect(ranges).toHaveBeenCalledExactlyOnceWith(10000, 10080)
    expect(createValueRange.mock.calls.length).toBeLessThan(40)
    expect(screen.getByRole('link')).toHaveAttribute('href', 'orbit://task/demo')
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})
