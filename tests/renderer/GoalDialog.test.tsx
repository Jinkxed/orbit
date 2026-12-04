import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { GoalDialog } from '../../src/renderer/goal/GoalDialog'
import type { NewGoal } from '../../src/shared/types'

/** A new-goal dialog the way the board's card opens it: open until it closes itself. */
function Opened({ onSubmit }: { onSubmit(value: NewGoal): void | Promise<void> }) {
  const [open, setOpen] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <GoalDialog open={open} onOpenChange={setOpen} onSubmit={onSubmit} />
    </>
  )
}

describe('GoalDialog (new goal)', () => {
  it('creates a goal with the chosen icon and color, then closes', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    render(<Opened onSubmit={onSubmit} />)
    const dialog = await screen.findByRole('dialog', { name: 'New goal' })
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Q4 hiring plan' } })
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Rocket' }))
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Pink' }))
    expect(within(dialog).getByRole('radio', { name: 'Rocket' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create goal' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ title: 'Q4 hiring plan', icon: 'rocket', color: 'fg-data-pink' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('create is disabled until the goal has a title', async () => {
    render(<Opened onSubmit={vi.fn()} />)
    const dialog = await screen.findByRole('dialog', { name: 'New goal' })
    expect(within(dialog).getByRole('button', { name: 'Create goal' })).toBeDisabled()
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: '   ' } })
    expect(within(dialog).getByRole('button', { name: 'Create goal' })).toBeDisabled()
  })

  it('each opening starts fresh, and a re-render while open keeps what was typed', async () => {
    const onSubmit = vi.fn()
    const view = render(<Opened onSubmit={onSubmit} />)
    let dialog = await screen.findByRole('dialog', { name: 'New goal' })
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Half typed' } })
    // A broadcast re-renders the owner while the dialog is open.
    view.rerender(<Opened onSubmit={onSubmit} />)
    expect(within(dialog).getByLabelText('Title')).toHaveValue('Half typed')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    dialog = await screen.findByRole('dialog', { name: 'New goal' })
    expect(within(dialog).getByLabelText('Title')).toHaveValue('')
  })
})
