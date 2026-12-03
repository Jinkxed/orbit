import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { DropdownSelect, InputControlItem, RadioGroup, ToggleGroup, VerticalTabs } from '../../src/design-system'

const ITEMS = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta', disabled: true },
  { value: 'c', label: 'Gamma' },
]

/** A ToggleGroup that keeps its own choice, reporting each change. */
function Toggle({ onChange, items = ITEMS, start = 'a' }: { onChange?: (v: string) => void; items?: typeof ITEMS; start?: string }) {
  const [value, setValue] = useState(start)
  return (
    <ToggleGroup
      aria-label="Pick"
      items={items}
      value={value}
      onValueChange={(v) => {
        onChange?.(v)
        setValue(v)
      }}
    />
  )
}

const radio = (name: string) => screen.getByRole('radio', { name })

describe('ToggleGroup', () => {
  it('is a named radio group with one tab stop on the chosen item, and its data attributes', () => {
    render(<Toggle />)
    const group = screen.getByRole('radiogroup', { name: 'Pick' })
    expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(radio('Alpha')).toHaveAttribute('aria-checked', 'true')
    expect(radio('Alpha')).toHaveAttribute('tabindex', '0')
    expect(radio('Alpha')).toHaveAttribute('data-state', 'on')
    expect(radio('Alpha')).toHaveAttribute('data-active')
    expect(radio('Alpha')).toHaveAttribute('data-value', 'a')
    expect(radio('Gamma')).toHaveAttribute('tabindex', '-1')
    expect(radio('Gamma')).toHaveAttribute('data-state', 'off')
    expect(radio('Gamma')).not.toHaveAttribute('data-active')
    expect(radio('Beta')).toBeDisabled()
    expect(radio('Beta')).toHaveAttribute('data-disabled', '')
    expect(group).not.toHaveAttribute('data-size')
    expect(group).not.toHaveAttribute('data-variant')
  })

  it('the arrow keys choose, skip disabled items and wrap; Home and End go to the ends', () => {
    const onChange = vi.fn()
    render(<Toggle onChange={onChange} />)
    radio('Alpha').focus()
    fireEvent.keyDown(radio('Alpha'), { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith('c')
    expect(radio('Gamma')).toHaveFocus()
    expect(radio('Gamma')).toHaveAttribute('aria-checked', 'true')
    expect(radio('Gamma')).toHaveAttribute('tabindex', '0')
    fireEvent.keyDown(radio('Gamma'), { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith('a')
    expect(radio('Alpha')).toHaveFocus()
    fireEvent.keyDown(radio('Alpha'), { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith('c')
    fireEvent.keyDown(radio('Gamma'), { key: 'Home' })
    expect(onChange).toHaveBeenLastCalledWith('a')
    fireEvent.keyDown(radio('Alpha'), { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith('c')
    onChange.mockClear()
    fireEvent.keyDown(radio('Gamma'), { key: 'a' })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a click chooses; pressing the chosen item again keeps it', () => {
    const onChange = vi.fn()
    render(<Toggle onChange={onChange} />)
    fireEvent.click(radio('Alpha'))
    expect(onChange).not.toHaveBeenCalled()
    expect(radio('Alpha')).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(radio('Gamma'))
    expect(onChange).toHaveBeenCalledWith('c')
    expect(radio('Gamma')).toHaveAttribute('aria-checked', 'true')
  })

  it('a key the caller already handled does nothing more', () => {
    const onChange = vi.fn()
    render(<ToggleGroup aria-label="Pick" items={ITEMS} value="a" onValueChange={onChange} onKeyDown={(e) => e.preventDefault()} />)
    fireEvent.keyDown(radio('Alpha'), { key: 'ArrowRight' })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('the highlight glides only on a new choice, and follows items that arrive later', async () => {
    const { container, rerender } = render(<ToggleGroup aria-label="Pick" items={ITEMS.slice(0, 1)} value="c" />)
    const highlight = container.querySelector('[aria-hidden]') as HTMLElement
    expect(highlight.hidden).toBe(true)
    // The chosen item arrives without the value changing: the group's child list moving is what places it.
    rerender(<ToggleGroup aria-label="Pick" items={ITEMS} value="c" />)
    await act(async () => {})
    expect(highlight.hidden).toBe(false)
    expect(highlight).not.toHaveAttribute('data-glide')
    rerender(<ToggleGroup aria-label="Pick" items={ITEMS} value="a" />)
    expect(highlight).toHaveAttribute('data-glide')
  })
})

describe('VerticalTabs keys', () => {
  it('the arrows choose the next enabled tab and wrap', () => {
    const onChange = vi.fn()
    render(<VerticalTabs aria-label="Sections" items={ITEMS} value="c" onValueChange={onChange} />)
    const gamma = screen.getByRole('tab', { name: 'Gamma' })
    fireEvent.keyDown(gamma, { key: 'ArrowDown' })
    expect(onChange).toHaveBeenLastCalledWith('a')
    expect(screen.getByRole('tab', { name: 'Alpha' })).toHaveFocus()
    fireEvent.keyDown(gamma, { key: 'End' }) // already there: nothing to choose
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('a click chooses another tab, and clicking the chosen tab changes nothing, like the keys', () => {
    const onChange = vi.fn()
    render(<VerticalTabs aria-label="Sections" items={ITEMS} value="c" onValueChange={onChange} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Gamma' }))
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('tab', { name: 'Alpha' }))
    expect(onChange).toHaveBeenCalledWith('a')
  })
})

describe('DropdownSelect', () => {
  const OPTIONS = [
    { value: 'opus', label: 'Opus' },
    { value: 'sonnet', label: 'Sonnet' },
  ]

  it('shows the chosen option, and no choice for a value that is none of the options', () => {
    const { rerender } = render(<DropdownSelect name="Model" options={OPTIONS} value="sonnet" onValueChange={() => {}} />)
    expect(screen.getByRole('button', { name: 'Model: Sonnet' })).toBeInTheDocument()
    rerender(<DropdownSelect name="Model" options={OPTIONS} value="haiku" onValueChange={() => {}} />)
    expect(screen.queryByRole('button', { name: 'Model: Opus' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Model:' })).toBeInTheDocument()
  })
})

describe('RadioGroup keys', () => {
  function Group() {
    const [picked, setPicked] = useState('one')
    return (
      <RadioGroup aria-label="Count">
        {['one', 'two', 'three'].map((n) => (
          <div key={n}>
            <InputControlItem label={n} state={n === 'two' ? 'disabled' : n === picked ? 'selected' : 'enabled'} onToggle={() => setPicked(n)} />
          </div>
        ))}
      </RadioGroup>
    )
  }

  it('the arrows move the choice through enabled rows, however deep they nest, and wrap', () => {
    render(<Group />)
    const one = screen.getByRole('radio', { name: 'one' })
    fireEvent.keyDown(one, { key: 'ArrowDown' })
    const three = screen.getByRole('radio', { name: 'three' })
    expect(three).toHaveFocus()
    expect(three).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(three, { key: 'ArrowDown' })
    expect(one).toHaveFocus()
    expect(one).toHaveAttribute('aria-checked', 'true')
    expect(one).not.toHaveAttribute('data-size')
    expect(one).not.toHaveAttribute('data-hierarchy')
  })
})

describe('InputControlItem', () => {
  it('a checked row can be disabled: it reads as checked, styles as disabled and answers nothing', () => {
    const onToggle = vi.fn()
    render(<InputControlItem variant="checkbox" label="Show" state="selected" disabled onToggle={onToggle} />)
    const box = screen.getByRole('checkbox', { name: 'Show' })
    expect(box).toHaveAttribute('aria-checked', 'true')
    expect(box).toHaveAttribute('aria-disabled', 'true')
    expect(box).toHaveAttribute('data-state', 'disabled')
    expect(box).toHaveAttribute('tabindex', '-1')
    expect(box.querySelector('svg')).not.toBeNull()
    fireEvent.click(box)
    fireEvent.keyDown(box, { key: ' ', code: 'Space' })
    expect(onToggle).not.toHaveBeenCalled()
  })
})
