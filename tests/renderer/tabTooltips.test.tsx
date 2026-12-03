import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TooltipButton, VerticalTabs } from '@orbit/design-system'

const items = [
  { value: 'home', label: 'Home', tooltip: 'Home' },
  { value: 'tasks', label: 'Tasks' },
]

describe('tab tooltips (the design system tooltip, with the tab itself as its trigger)', () => {
  it('a VerticalTabs tab shows its tooltip on hover, stays a direct child of the tablist, and has no native title', () => {
    render(<VerticalTabs aria-label="Nav" items={items} value="home" />)
    const home = screen.getByRole('tab', { name: 'Home' })
    // The sliding highlight finds tabs among the tablist's own children: no wrapper in between.
    expect(home.parentElement).toBe(screen.getByRole('tablist', { name: 'Nav' }))
    expect(home).not.toHaveAttribute('title')
    fireEvent.mouseEnter(home)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Home')
    // The name says the same words already, so the tooltip does not describe the tab twice.
    expect(home).not.toHaveAttribute('aria-describedby')
    fireEvent.mouseLeave(home)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('a tab without a tooltip shows none', () => {
    render(<VerticalTabs aria-label="Nav" items={items} value="home" />)
    fireEvent.mouseEnter(screen.getByRole('tab', { name: 'Tasks' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('keyboard focus opens it; Escape closes it and is kept, and a second Escape goes on to the window', () => {
    const onWindowEscape = vi.fn()
    window.addEventListener('keydown', onWindowEscape)
    try {
      render(
        <div role="tablist" aria-label="Strip">
          <TooltipButton role="tab" tooltip="Pricing model · Working">
            P
          </TooltipButton>
        </div>,
      )
      const tab = screen.getByRole('tab')
      // Keyboard focus (focus-visible) opens it.
      act(() => tab.focus())
      expect(screen.getByRole('tooltip')).toHaveTextContent('Pricing model · Working')
      fireEvent.keyDown(tab, { key: 'Escape' })
      expect(screen.queryByRole('tooltip')).toBeNull()
      expect(onWindowEscape).not.toHaveBeenCalled()
      // Closed, Escape is not the tooltip's: Settings' Escape (back) still hears it.
      fireEvent.keyDown(tab, { key: 'Escape' })
      expect(onWindowEscape).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', onWindowEscape)
    }
  })

  it('focus that is not keyboard focus (a click, the window coming back) opens no tooltip', () => {
    render(<TooltipButton tooltip="Home">H</TooltipButton>)
    const button = screen.getByRole('button')
    // A focus event with nothing focus-visible: what a click or the window's focus restore leaves.
    fireEvent.focus(button)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('starting a drag closes the tooltip, which would otherwise float where the tab was', () => {
    const onDragStart = vi.fn()
    render(
      <TooltipButton tooltip="Pricing model" draggable onDragStart={onDragStart}>
        P
      </TooltipButton>,
    )
    const button = screen.getByRole('button')
    fireEvent.mouseEnter(button)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    fireEvent.dragStart(button)
    expect(screen.queryByRole('tooltip')).toBeNull()
    // The caller's own handler still runs.
    expect(onDragStart).toHaveBeenCalledTimes(1)
  })

  it("keeps the caller's own aria-describedby, with the tooltip's after it when it describes", () => {
    render(
      <>
        <p id="hint">Opens in a new window</p>
        <TooltipButton aria-describedby="hint" tooltip="More words" describes>
          Open
        </TooltipButton>
      </>,
    )
    const button = screen.getByRole('button', { name: 'Open' })
    expect(button).toHaveAttribute('aria-describedby', 'hint')
    fireEvent.mouseEnter(button)
    const [own, tip] = button.getAttribute('aria-describedby')!.split(' ')
    expect(own).toBe('hint')
    expect(document.getElementById(tip!)).toHaveTextContent('More words')
  })

  it('TooltipButton passes its button props through and takes no native title', () => {
    const onClick = vi.fn()
    render(
      <TooltipButton tooltip="Full title" className="x" data-pin="k" onClick={onClick}>
        Short
      </TooltipButton>,
    )
    const button = screen.getByRole('button', { name: 'Short' })
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveAttribute('data-pin', 'k')
    expect(button).not.toHaveAttribute('title')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
