import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Tag } from '@orbit/design-system'

describe('Tag', () => {
  it('is a label alone without onRemove', () => {
    render(<Tag color="outline">notes</Tag>)
    expect(screen.getByText('notes')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('with onRemove, a button named by removeLabel after the label calls it', () => {
    const onRemove = vi.fn()
    render(
      <Tag color="outline" title="/Users/me/notes" onRemove={onRemove} removeLabel="Remove folder notes">
        notes
      </Tag>,
    )
    const remove = screen.getByRole('button', { name: 'Remove folder notes' })
    expect(remove).toHaveAttribute('type', 'button')
    // After the label, inside the tag, so the tag's title covers both.
    const tag = screen.getByTitle('/Users/me/notes')
    expect(tag).toContainElement(remove)
    expect(tag.lastElementChild).toBe(remove)
    expect(remove.previousElementSibling).toHaveTextContent('notes')
    fireEvent.click(remove)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('removeDisabled turns the button off, and a click then does nothing', () => {
    const onRemove = vi.fn()
    render(
      <Tag onRemove={onRemove} removeLabel="Remove folder notes" removeDisabled>
        notes
      </Tag>,
    )
    const remove = screen.getByRole('button', { name: 'Remove folder notes' })
    expect(remove).toBeDisabled()
    fireEvent.click(remove)
    expect(onRemove).not.toHaveBeenCalled()
  })

  it('labelClassName lands on the label, never on the tag or the button', () => {
    render(
      <Tag className="outer" labelClassName="capped" onRemove={() => {}} removeLabel="Remove">
        a-long-folder-name
      </Tag>,
    )
    const label = screen.getByText('a-long-folder-name')
    expect(label).toHaveClass('capped')
    expect(label.parentElement).toHaveClass('outer')
    expect(label.parentElement).not.toHaveClass('capped')
    expect(screen.getByRole('button', { name: 'Remove' })).not.toHaveClass('capped')
  })

  it('a remove button always has its name: removeLabel is required with onRemove, and alone means nothing (typecheck)', () => {
    // Checked by `pnpm typecheck` (tests/renderer is in tsconfig.web.json): each line below must stay an error.
    // @ts-expect-error onRemove without removeLabel would render a nameless button.
    const nameless = <Tag onRemove={() => {}}>notes</Tag>
    // @ts-expect-error removeLabel without onRemove names a button that is not there.
    const orphan = <Tag removeLabel="Remove folder notes">notes</Tag>
    render(
      <>
        {nameless}
        {orphan}
      </>,
    )
    // At runtime the nameless one still renders its button; only the types keep it from being written.
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })
})
