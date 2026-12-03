import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { HoverTooltip } from '@orbit/design-system'
import styles from '../../src/design-system/HoverTooltip.module.css'
import { MenuList } from '../../src/renderer/MenuList'

describe('HoverTooltip trigger width', () => {
  it('has real class names to check against', () => {
    expect(styles.trigger).toBeTruthy()
    expect(styles.fill).toBeTruthy()
    expect(styles.fill).not.toBe(styles.trigger)
  })

  it('hugs its content by default: the trigger never gets the fill class', () => {
    render(
      <HoverTooltip content="Pin to top" focusable={false} data-testid="tip">
        <button type="button">Pin</button>
      </HoverTooltip>,
    )
    const trigger = screen.getByTestId('tip')
    expect(trigger).toHaveClass(styles.trigger)
    expect(trigger).not.toHaveClass(styles.fill)
  })

  it('fills its parent when asked, keeping the class the caller passes', () => {
    render(
      <HoverTooltip content="A tab for one outcome" focusable={false} fill className="row" data-testid="tip">
        <div role="menuitem">New Goal</div>
      </HoverTooltip>,
    )
    const trigger = screen.getByTestId('tip')
    expect(trigger).toHaveClass(styles.trigger, styles.fill, 'row')
  })

  it('an inline trigger is a span that hugs its words', () => {
    render(
      <p>
        On{' '}
        <HoverTooltip content="main is ahead" inline focusable={false} data-testid="tip">
          main
        </HoverTooltip>
      </p>,
    )
    const trigger = screen.getByTestId('tip')
    expect(trigger.tagName).toBe('SPAN')
    expect(trigger).toHaveClass(styles.trigger, styles.inline)
    expect(trigger).not.toHaveClass(styles.fill)
  })

  it("a menu row's tooltip fills the menu, so the row's highlight spans it", () => {
    render(<MenuList label="New" items={[{ label: 'New Goal', tooltip: 'A tab for one outcome', onSelect: () => {} }]} onClose={() => {}} />)
    const wrapper = screen.getByRole('menuitem', { name: 'New Goal' }).parentElement
    expect(wrapper).toHaveClass(styles.trigger, styles.fill)
  })
})
