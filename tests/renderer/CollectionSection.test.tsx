import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { CollectionSection, type CollectionSectionProps } from '../../src/renderer/sites/CollectionSection'
import type { CollectionSite, SiteCollection } from '../../src/shared/siteCollections'
import { previewAddress, shownAddress } from '../../src/shared/siteCollections'

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const KEY = 'mcp:claude:acme:staff'

const site = (id: string, over: Partial<CollectionSite> = {}): CollectionSite => ({
  key: `${KEY}:${id}`,
  id,
  title: `Site ${id}`,
  url: `https://plan-${id}.sites.example.test/`,
  updatedAt: '2026-12-07T10:00:00.000Z',
  name: `plan-${id}`,
  mine: true,
  owner: null,
  ...over,
})

const collection = (over: Partial<SiteCollection> = {}): SiteCollection => ({
  key: KEY,
  identity: 'mcp-server:acme:staff',
  label: 'Acme Sites',
  via: 'claude',
  sites: [site('a'), site('b', { mine: false, owner: 'Dana' }), site('c', { name: null, url: null })],
  error: null,
  readAt: '2026-12-07T11:58:00.000Z',
  hasMine: true,
  canChangeTitle: true,
  canChangeAddress: true,
  addressBreaksLinks: true,
  ...over,
})

function renderSection(over: Partial<SiteCollection> = {}, props: Partial<CollectionSectionProps> = {}) {
  const handlers = {
    onOpen: vi.fn().mockResolvedValue(undefined),
    onChangeTitle: vi.fn().mockResolvedValue(undefined),
    onChangeAddress: vi.fn().mockResolvedValue(undefined),
    ...props,
  }
  render(<CollectionSection collection={collection(over)} now={NOW} {...handlers} />)
  return { section: screen.getByRole('region', { name: over.label ?? 'Acme Sites' }), ...handlers }
}

const rowNames = (section: HTMLElement) => within(section).queryAllByRole('listitem').map((li) => li.getAttribute('aria-label'))

describe('CollectionSection', () => {
  it("shows the caller's sites with a Mine / Everyone switch, the count and how fresh the list is", () => {
    const { section } = renderSection()
    expect(within(section).getByRole('heading', { name: 'Acme Sites' })).toBeInTheDocument()
    expect(within(section).getByText('Updated 2m ago · through Claude Code')).toBeInTheDocument()
    expect(within(section).getByRole('radio', { name: 'Mine' })).toHaveAttribute('aria-checked', 'true')
    expect(rowNames(section)).toEqual(['Site a', 'Site c'])
    expect(within(section).getByText('2')).toBeInTheDocument()
    fireEvent.click(within(section).getByRole('radio', { name: 'Everyone' }))
    expect(rowNames(section)).toEqual(['Site a', 'Site b', 'Site c'])
    // The owner shows only on a site that is not the caller's.
    expect(within(section).getByText('Dana')).toBeInTheDocument()
  })

  it('has no switch when no site says whose it is, and shows every site', () => {
    const { section } = renderSection({ hasMine: false, sites: [site('a', { mine: null }), site('b', { mine: null })] })
    expect(within(section).queryByRole('radiogroup')).toBeNull()
    expect(rowNames(section)).toEqual(['Site a', 'Site b'])
  })

  it('shows a row address as host and path, and no Open or Copy for a site without one', () => {
    const { section } = renderSection()
    const a = within(section).getByRole('listitem', { name: 'Site a' })
    expect(within(a).getByText('plan-a.sites.example.test')).toBeInTheDocument()
    expect(within(a).getByRole('button', { name: 'Open Site a' })).toBeInTheDocument()
    const c = within(section).getByRole('listitem', { name: 'Site c' })
    expect(within(c).getByText('No address')).toBeInTheDocument()
    expect(within(c).queryByRole('button', { name: /Open|Copy/ })).toBeNull()
  })

  it('says why a collection could not be read, above the list it kept, and how old that list is', () => {
    const { section } = renderSection({ error: 'Sign in to Acme Sites: claude.ai Settings > Connectors.', readAt: '2026-12-07T11:56:00.000Z' })
    expect(within(section).getByText('Sign in to Acme Sites: claude.ai Settings > Connectors.')).toBeInTheDocument()
    expect(within(section).getByText('as of 4m ago · through Claude Code')).toBeInTheDocument()
    expect(rowNames(section)).toContain('Site a')
  })

  it('says so when a collection has no sites yet', () => {
    const { section } = renderSection({ sites: [], hasMine: false })
    expect(within(section).getByText('No sites yet')).toBeInTheDocument()
  })

  it('offers only the changes its collection has, Change address only on sites with a name, and no menu with neither', () => {
    const { section } = renderSection({ hasMine: false })
    const menuOf = (title: string) => {
      fireEvent.click(within(section).getByRole('button', { name: `Manage ${title}` }))
      const items = within(screen.getByRole('menu')).getAllByRole('menuitem').map((m) => m.textContent)
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
      return items
    }
    expect(menuOf('Site a')).toEqual(['Change title', 'Change address'])
    expect(menuOf('Site c')).toEqual(['Change title'])
  })

  it('offers no Change title for a title too long to send back whole', () => {
    const { section } = renderSection({ hasMine: false, sites: [site('a', { title: 'T'.repeat(10_001) })] })
    fireEvent.click(within(section).getByRole('button', { name: /^Manage T+$/ }))
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Change address'])
  })

  it('has no menu when the collection offers no change', () => {
    const { section } = renderSection({ canChangeTitle: false, canChangeAddress: false })
    expect(within(section).queryByRole('button', { name: /Manage/ })).toBeNull()
  })

  it('changes a title in place: Enter saves through the collection, Escape cancels, a refusal shows under the row', async () => {
    const onChangeTitle = vi.fn().mockRejectedValueOnce(new Error('That title is not allowed here.')).mockResolvedValue(undefined)
    const { section } = renderSection({}, { onChangeTitle })
    const begin = () => {
      fireEvent.click(within(section).getByRole('button', { name: 'Manage Site a' }))
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change title' }))
      return within(section).getByRole('textbox', { name: 'Title of Site a' })
    }
    let field = begin()
    fireEvent.change(field, { target: { value: 'Nope' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(onChangeTitle).not.toHaveBeenCalled()

    field = begin()
    fireEvent.change(field, { target: { value: 'taken' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onChangeTitle).toHaveBeenCalledWith(KEY, 'a', 'taken', 'mcp-server:acme:staff')
    expect(await within(section).findByRole('alert')).toHaveTextContent('That title is not allowed here.')
  })

  it('changes an address after a warning and an explicit confirm, previews the new address, then focuses Copy link', async () => {
    const onChangeAddress = vi.fn().mockResolvedValue(undefined)
    const { section } = renderSection({}, { onChangeAddress })
    fireEvent.click(within(section).getByRole('button', { name: 'Manage Site a' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change address' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change address' })
    expect(within(dialog).getByText('The old link will stop working. Anyone who has it will need the new one.')).toBeInTheDocument()
    const confirm = within(dialog).getByRole('button', { name: 'Change Address and Break Old Link' })
    expect(confirm).toBeDisabled()
    fireEvent.change(within(dialog).getByLabelText('Address name'), { target: { value: 'board-deck' } })
    expect(within(dialog).getByText('board-deck.sites.example.test')).toBeInTheDocument()
    fireEvent.click(confirm)
    await waitFor(() => expect(onChangeAddress).toHaveBeenCalledWith(KEY, 'a', 'board-deck', true, 'mcp-server:acme:staff'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toHaveAttribute('aria-label', 'Copy link to Site a'))
  })

  it('reads the link policy as it is now: a refresh while the dialog is open changes its warning, its confirm and what is sent', async () => {
    const onChangeAddress = vi.fn().mockResolvedValue(undefined)
    const handlers = { onOpen: vi.fn(), onChangeTitle: vi.fn() }
    const { rerender } = render(<CollectionSection collection={collection({ addressBreaksLinks: false })} now={NOW} onChangeAddress={onChangeAddress} {...handlers} />)
    fireEvent.click(screen.getByRole('button', { name: 'Manage Site a' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change address' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change address' })
    expect(within(dialog).getByText('The old link keeps working.')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Address name'), { target: { value: 'board-deck' } })

    rerender(<CollectionSection collection={collection({ addressBreaksLinks: true })} now={NOW} onChangeAddress={onChangeAddress} {...handlers} />)
    expect(within(dialog).getByText('The old link will stop working. Anyone who has it will need the new one.')).toBeInTheDocument()
    // What was typed stays.
    expect(within(dialog).getByLabelText('Address name')).toHaveValue('board-deck')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change Address and Break Old Link' }))
    await waitFor(() => expect(onChangeAddress).toHaveBeenCalledWith(KEY, 'a', 'board-deck', true, 'mcp-server:acme:staff'))
  })

  it('follows a rename made elsewhere while untouched, so Enter never sends the old name back; keeps what was typed', async () => {
    const onChangeAddress = vi.fn().mockResolvedValue(undefined)
    const handlers = { onOpen: vi.fn(), onChangeTitle: vi.fn(), onChangeAddress }
    const renamed = (name: string) => collection({ sites: [site('a', { name, url: `https://${name}.sites.example.test/` })] })
    const { rerender } = render(<CollectionSection collection={renamed('plan-a')} now={NOW} {...handlers} />)
    fireEvent.click(screen.getByRole('button', { name: 'Manage Site a' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change address' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change address' })
    rerender(<CollectionSection collection={renamed('plan-new')} now={NOW} {...handlers} />)
    const field = within(dialog).getByLabelText('Address name')
    expect(field).toHaveValue('plan-new')
    expect(within(dialog).getByRole('button', { name: 'Change Address and Break Old Link' })).toBeDisabled()
    fireEvent.submit(field.closest('form')!)
    expect(onChangeAddress).not.toHaveBeenCalled()

    fireEvent.change(field, { target: { value: 'mine' } })
    rerender(<CollectionSection collection={renamed('plan-newer')} now={NOW} {...handlers} />)
    expect(within(dialog).getByLabelText('Address name')).toHaveValue('mine')
  })

  it('closes for good when its site stops listing: listed again, the dialog does not reopen by itself', async () => {
    const handlers = { onOpen: vi.fn(), onChangeTitle: vi.fn(), onChangeAddress: vi.fn() }
    const { rerender } = render(<CollectionSection collection={collection()} now={NOW} {...handlers} />)
    fireEvent.click(screen.getByRole('button', { name: 'Manage Site a' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change address' }))
    await screen.findByRole('dialog', { name: 'Change address' })
    rerender(<CollectionSection collection={collection({ sites: [site('b', { mine: false, owner: 'Dana' })] })} now={NOW} {...handlers} />)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<CollectionSection collection={collection()} now={NOW} {...handlers} />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it("keeps the dialog open with the server's sentence when the change is refused, and says the link survives when it does", async () => {
    const onChangeAddress = vi.fn().mockRejectedValue(new Error('The address launch is taken.'))
    const { section } = renderSection({ addressBreaksLinks: false }, { onChangeAddress })
    fireEvent.click(within(section).getByRole('button', { name: 'Manage Site a' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change address' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change address' })
    expect(within(dialog).getByText('The old link keeps working.')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Address name'), { target: { value: 'launch' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change Address' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The address launch is taken.')
    expect(onChangeAddress).toHaveBeenCalledWith(KEY, 'a', 'launch', false, 'mcp-server:acme:staff')
  })
})

describe('CollectionSection, opening and the CLI', () => {
  it('says a collection read through Codex is, before any read worked', () => {
    const { section } = renderSection({ via: 'codex', readAt: null, error: "Couldn't read Acme Sites: boom" })
    expect(within(section).getByText('through Codex')).toBeInTheDocument()
  })

  it('keeps the menu while a site opens: an Open is not a save', async () => {
    let done!: () => void
    const onOpen = vi.fn(() => new Promise<void>((r) => (done = r)))
    const { section } = renderSection({ hasMine: false }, { onOpen })
    fireEvent.click(within(section).getByRole('button', { name: 'Open Site a' }))
    expect(within(section).getByRole('button', { name: 'Open Site a' })).toBeDisabled()
    expect(within(section).queryByRole('status')).toBeNull()
    expect(within(section).getByRole('button', { name: 'Manage Site a' })).toBeInTheDocument()
    done()
    await waitFor(() => expect(within(section).getByRole('button', { name: 'Open Site a' })).toBeEnabled())
  })
})

describe('CollectionSection while changing', () => {
  it("says none are the caller's when only others' sites are listed", () => {
    const { section } = renderSection({ sites: [site('b', { mine: false, owner: 'Dana' })] })
    expect(within(section).getByText('None of these are yours yet')).toBeInTheDocument()
  })

  it('says nothing of whose sites are when every one of the caller’s, or every site, moved to a group', () => {
    // a and c are the caller's, both grouped: b (Dana's) still lists, under Everyone; Mine shows nothing and says nothing.
    const { section } = renderSection({}, { grouped: new Set(['mcp-server:acme:staff:a', 'mcp-server:acme:staff:c']) })
    expect(rowNames(section)).toEqual([])
    expect(within(section).queryByText('None of these are yours yet')).toBeNull()
    expect(within(section).queryByText('No sites yet')).toBeNull()
    fireEvent.click(within(section).getByRole('radio', { name: 'Everyone' }))
    expect(rowNames(section)).toEqual(['Site b'])
  })

  it('says nothing when every site moved to a group, though none is the caller’s', () => {
    const { section } = renderSection(
      { hasMine: true, sites: [site('b', { mine: false, owner: 'Dana' }), site('d', { mine: false, owner: 'Dana' })] },
      { grouped: new Set(['mcp-server:acme:staff:b', 'mcp-server:acme:staff:d']) },
    )
    expect(rowNames(section)).toEqual([])
    expect(within(section).queryByText('None of these are yours yet')).toBeNull()
  })

  it('retires a pending edit when a replacement server reuses the site ID and leaves its new draft alone', async () => {
    const save = deferred()
    const handlers = { onOpen: vi.fn(), onChangeTitle: vi.fn(), onChangeAddress: vi.fn(() => save.promise) }
    const { rerender } = render(<CollectionSection collection={collection({ addressBreaksLinks: false })} now={NOW} {...handlers} />)
    const editAddress = async (value: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'Manage Site a' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Change address' }))
      const dialog = within(await screen.findByRole('dialog'))
      fireEvent.change(dialog.getByLabelText('Address name'), { target: { value } })
      return dialog
    }
    const first = await editAddress('first')
    fireEvent.click(first.getByRole('button', { name: 'Change Address' }))
    expect(handlers.onChangeAddress).toHaveBeenCalledTimes(1)
    rerender(<CollectionSection collection={collection({ serverIdentity: 'replacement' })} now={NOW} {...handlers} />)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await editAddress('second')
    await act(async () => save.resolve())
    expect(screen.getByLabelText('Address name')).toHaveValue('second')
    expect(handlers.onChangeAddress).toHaveBeenCalledTimes(1)
  })

  it('shows a spinner in place of the menu while a title is saved', async () => {
    let done!: () => void
    const onChangeTitle = vi.fn(() => new Promise<void>((r) => (done = r)))
    const { section } = renderSection({ hasMine: false }, { onChangeTitle })
    fireEvent.click(within(section).getByRole('button', { name: 'Manage Site a' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change title' }))
    const field = within(section).getByRole('textbox', { name: 'Title of Site a' })
    fireEvent.change(field, { target: { value: 'New' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(within(section).getByRole('status', { name: 'Saving Site a' })).toBeInTheDocument()
    expect(within(section).queryByRole('button', { name: 'Manage Site a' })).toBeNull()
    done()
    await waitFor(() => expect(within(section).getByRole('button', { name: 'Manage Site a' })).toBeInTheDocument())
  })

  it('keeps the address dialog open on Escape while the change is saved, and shows how it ended', async () => {
    let refuse!: (err: Error) => void
    const onChangeAddress = vi.fn(() => new Promise<void>((_r, reject) => (refuse = reject)))
    const { section } = renderSection({}, { onChangeAddress })
    fireEvent.click(within(section).getByRole('button', { name: 'Manage Site a' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change address' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change address' })
    fireEvent.change(within(dialog).getByLabelText('Address name'), { target: { value: 'plan-z' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change Address and Break Old Link' }))
    await waitFor(() => expect(onChangeAddress).toHaveBeenCalled())
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'Change address' })).toBeInTheDocument()
    refuse(new Error('The address plan-z is taken.'))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The address plan-z is taken.')
  })
})

describe('addresses', () => {
  it('shows host and path without the scheme or a lone slash', () => {
    expect(shownAddress('https://a.example.test/')).toBe('a.example.test')
    expect(shownAddress('https://example.test/s/a')).toBe('example.test/s/a')
  })

  it('previews only when the address holds the name exactly once', () => {
    expect(previewAddress('https://q3.example.test/', 'q3', 'q4')).toBe('https://q4.example.test/')
    expect(previewAddress('https://example.test/q3/q3', 'q3', 'q4')).toBeNull()
    expect(previewAddress('https://example.test/', 'q3', 'q4')).toBeNull()
    expect(previewAddress(null, 'q3', 'q4')).toBeNull()
  })
})
