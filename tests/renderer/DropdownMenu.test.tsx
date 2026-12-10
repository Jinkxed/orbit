import { DropdownMenu } from '@orbit/design-system'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

describe('DropdownMenu contextmenu handling', () => {
  it('suppresses the window context menu on menu rows while keeping inputs and textareas unprevented', () => {
    render(
      <div>
        <DropdownMenu>
          <div role="menuitem">Unpin</div>
          <input aria-label="Filter" />
          <textarea aria-label="Notes" />
        </DropdownMenu>
      </div>,
    )

    const rowEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    expect(screen.getByRole('menuitem', { name: 'Unpin' }).dispatchEvent(rowEvent)).toBe(false)

    const inputEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    expect(screen.getByRole('textbox', { name: 'Filter' }).dispatchEvent(inputEvent)).toBe(true)

    const textareaEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    expect(screen.getByRole('textbox', { name: 'Notes' }).dispatchEvent(textareaEvent)).toBe(true)
  })
})
