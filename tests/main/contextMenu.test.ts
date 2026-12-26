// @vitest-environment node
import type { ContextMenuParams, EditFlags, MenuItemConstructorOptions, PopupOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import {
  claimMenuSlot,
  contextMenuTemplate,
  copyableLink,
  isAppOriginUrl,
  lookUpLabel,
  menuAnchor,
  terminalMenuTemplate,
  wireContextMenu,
  type ContextMenuDeps,
  type MenuContents,
} from '../../src/main/contextMenu'
import { APP_PAGE_URL } from '../../src/main/appScheme'
import { deferred } from '../deferred'
import { clickMenuItem, menuItem, menuShape } from './helpers'

const PACKAGED_APP = APP_PAGE_URL
const DEV_APP = 'http://localhost:5173/'

function flags(over: Partial<EditFlags> = {}): EditFlags {
  return {
    canUndo: false,
    canRedo: false,
    canCut: false,
    canCopy: false,
    canPaste: false,
    canDelete: false,
    canSelectAll: true,
    canEditRichly: false,
    ...over,
  }
}

function params(over: Partial<ContextMenuParams> = {}): ContextMenuParams {
  return {
    x: 40,
    y: 90,
    frame: null,
    linkURL: '',
    linkText: '',
    pageURL: PACKAGED_APP,
    frameURL: PACKAGED_APP,
    srcURL: '',
    mediaType: 'none',
    hasImageContents: false,
    isEditable: false,
    selectionText: '',
    titleText: '',
    altText: '',
    suggestedFilename: '',
    selectionRect: { x: 0, y: 0, width: 0, height: 0 },
    selectionStartOffset: 0,
    referrerPolicy: { url: '', policy: 'default' },
    misspelledWord: '',
    dictionarySuggestions: [],
    frameCharset: 'UTF-8',
    formControlType: 'none',
    spellcheckEnabled: true,
    menuSourceType: 'mouse',
    mediaFlags: {
      inError: false,
      isPaused: false,
      isMuted: false,
      hasAudio: false,
      isLooping: false,
      isControlsVisible: false,
      canToggleControls: false,
      canPrint: false,
      canSave: false,
      canShowPictureInPicture: false,
      isShowingPictureInPicture: false,
      canRotate: false,
      canLoop: false,
    },
    editFlags: flags(),
    ...over,
  }
}

function fakeContents() {
  const contents: { [K in keyof MenuContents]: ReturnType<typeof vi.fn<MenuContents[K]>> } = {
    undo: vi.fn(),
    redo: vi.fn(),
    cut: vi.fn(),
    copy: vi.fn(),
    paste: vi.fn(),
    selectAll: vi.fn(),
    replaceMisspelling: vi.fn(),
    addWordToSpellCheckerDictionary: vi.fn(),
    showDefinitionForSelection: vi.fn(),
    copyImageAt: vi.fn(),
  }
  return contents
}

function defaultDeps(over: Partial<ContextMenuDeps> = {}): ContextMenuDeps & { copied: string[] } {
  const copied: string[] = []
  return {
    appUrl: PACKAGED_APP,
    clipboardHasContent: false,
    writeText: (text) => copied.push(text),
    platform: 'darwin',
    copied,
    ...over,
  }
}

describe('contextMenuTemplate on read-only session content', () => {
  it('offers Look Up, Copy and Select All when text is selected in the session view', () => {
    const wc = fakeContents()
    const deps = defaultDeps()
    const items = contextMenuTemplate(
      params({ selectionText: 'orbit_session_id', editFlags: flags({ canCopy: true, canSelectAll: true }) }),
      wc,
      deps,
    )
    expect(menuShape(items)).toEqual(['Look Up “orbit_session_id”', '---', 'Copy', '---', 'Select All'])
    clickMenuItem(items, 'Look Up “orbit_session_id”')
    expect(wc.showDefinitionForSelection).toHaveBeenCalledTimes(1)
    clickMenuItem(items, 'Copy')
    expect(wc.copy).toHaveBeenCalledTimes(1)
    clickMenuItem(items, 'Select All')
    expect(wc.selectAll).toHaveBeenCalledTimes(1)
  })

  it('omits Look Up off macOS and collapses or truncates multiline selections cleanly without splitting code points', () => {
    expect(lookUpLabel('   \n\t  ')).toBeNull()
    expect(lookUpLabel('  first   line\nsecond\tline  ')).toBe('Look Up “first line second line”')
    expect(lookUpLabel(`${'a'.repeat(23)} bcdef`)).toBe(`Look Up “${'a'.repeat(23)}…”`)
    const astral = `${'🙂'.repeat(25)}`
    expect(lookUpLabel(astral)).toBe(`Look Up “${'🙂'.repeat(24)}…”`)

    const wc = fakeContents()
    const items = contextMenuTemplate(
      params({ selectionText: 'selected', editFlags: flags({ canCopy: true }) }),
      wc,
      defaultDeps({ platform: 'linux' }),
    )
    expect(menuShape(items)).toEqual(['Copy', '---', 'Select All'])
  })

  it('disables Copy and keeps Select All enabled when right-clicking unselected whitespace in a message or code block', () => {
    const wc = fakeContents()
    const items = contextMenuTemplate(params({ selectionText: '', editFlags: flags({ canCopy: false, canSelectAll: true }) }), wc, defaultDeps())
    expect(menuShape(items)).toEqual(['!Copy', '---', 'Select All'])
  })

  it('returns an empty template when nothing is selectable, copyable, linked or an image', () => {
    const wc = fakeContents()
    const items = contextMenuTemplate(params({ selectionText: '', editFlags: flags({ canCopy: false, canSelectAll: false }) }), wc, defaultDeps())
    expect(items).toEqual([])
  })

  it('offers Copy Link for web and orbit:// session links while rejecting file, relative and dev-origin URLs', () => {
    const wc = fakeContents()
    const deps = defaultDeps()
    const web = contextMenuTemplate(
      params({ linkURL: 'https://linear.app/example-workspace/issue/DEMO-4042', selectionText: 'DEMO-4042', editFlags: flags({ canCopy: true }) }),
      wc,
      deps,
    )
    expect(menuShape(web)).toEqual(['Look Up “DEMO-4042”', '---', 'Copy Link', '---', 'Copy', '---', 'Select All'])
    clickMenuItem(web, 'Copy Link')

    const orbit = contextMenuTemplate(
      params({ linkURL: 'orbit://session/claude/00000002-0000', selectionText: 'Fix login', editFlags: flags({ canCopy: true }) }),
      wc,
      deps,
    )
    clickMenuItem(orbit, 'Copy Link')

    expect(deps.copied).toEqual(['https://linear.app/example-workspace/issue/DEMO-4042', 'orbit://session/claude/00000002-0000'])

    expect(isAppOriginUrl('http://localhost:5173/Users/example/notes.md', DEV_APP)).toBe(true)
    expect(isAppOriginUrl('http://localhost:5173/src/a.ts', DEV_APP)).toBe(true)
    expect(isAppOriginUrl('http://localhost:3000/api/health', DEV_APP)).toBe(false)
    expect(isAppOriginUrl('https://example.com/a', PACKAGED_APP)).toBe(false)

    expect(copyableLink('http://localhost:3000/api/health', DEV_APP)).toBe('http://localhost:3000/api/health')
    expect(copyableLink('http://localhost:5173/src/a.ts', DEV_APP)).toBeNull()
    // Relative hrefs (resolved against Orbit's page) and explicit file: URLs are both omitted from Copy Link.
    expect(copyableLink('orbit-app://orbit/shared/types.ts', PACKAGED_APP)).toBeNull()
    expect(copyableLink('file:///Applications/Orbit.app/Contents/Resources/app.asar/out/shared/types.ts', PACKAGED_APP)).toBeNull()
    expect(copyableLink('file:///Users/example/notes.md', PACKAGED_APP)).toBeNull()
    expect(copyableLink('javascript:alert(1)', PACKAGED_APP)).toBeNull()
    expect(copyableLink('data:text/html,hi', PACKAGED_APP)).toBeNull()
    expect(copyableLink('orbit-file:///Users/example/a.png', PACKAGED_APP)).toBeNull()
  })

  it('copies supported Orbit object links and offers no copy action for unsupported Orbit URLs', () => {
    const wc = fakeContents()
    const deps = defaultDeps()
    const linkURL = 'orbit://meeting/local-meeting_'
    clickMenuItem(contextMenuTemplate(params({ linkURL }), wc, deps), 'Copy Link')
    expect(deps.copied).toEqual([linkURL])

    for (const unsupported of ['orbit://project/local-project', 'orbit://unknown/local-object', 'orbit://task/id?extra=1']) {
      expect(menuShape(contextMenuTemplate(params({ linkURL: unsupported }), wc, deps))).not.toContain('Copy Link')
    }
  })

  it('offers Copy Image at the clicked coordinates only when the image has loaded contents', () => {
    const wc = fakeContents()
    const loaded = contextMenuTemplate(
      params({ x: 120, y: 240, mediaType: 'image', hasImageContents: true }),
      wc,
      defaultDeps(),
    )
    expect(menuShape(loaded)).toEqual(['Copy Image', '---', '!Copy', '---', 'Select All'])
    clickMenuItem(loaded, 'Copy Image')
    expect(wc.copyImageAt).toHaveBeenCalledWith(120, 240)

    const broken = contextMenuTemplate(
      params({ mediaType: 'image', hasImageContents: false }),
      wc,
      defaultDeps(),
    )
    expect(menuShape(broken)).toEqual(['!Copy', '---', 'Select All'])
  })
})

describe('contextMenuTemplate on editable fields', () => {
  it('wires Undo, Redo, Cut, Copy, Paste and Select All to WebContents with their editFlags', () => {
    const wc = fakeContents()
    const items = contextMenuTemplate(
      params({
        isEditable: true,
        formControlType: 'text-area',
        selectionText: 'draft',
        editFlags: flags({ canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canSelectAll: true }),
      }),
      wc,
      defaultDeps(),
    )
    expect(menuShape(items)).toEqual([
      'Look Up “draft”',
      '---',
      'Undo',
      'Redo',
      '---',
      'Cut',
      'Copy',
      'Paste',
      '---',
      'Select All',
    ])
    clickMenuItem(items, 'Undo')
    clickMenuItem(items, 'Redo')
    clickMenuItem(items, 'Cut')
    clickMenuItem(items, 'Copy')
    clickMenuItem(items, 'Paste')
    clickMenuItem(items, 'Select All')
    expect(wc.undo).toHaveBeenCalledTimes(1)
    expect(wc.redo).toHaveBeenCalledTimes(1)
    expect(wc.cut).toHaveBeenCalledTimes(1)
    expect(wc.copy).toHaveBeenCalledTimes(1)
    expect(wc.paste).toHaveBeenCalledTimes(1)
    expect(wc.selectAll).toHaveBeenCalledTimes(1)
  })

  it('enables Paste in a textarea when the clipboard holds an image or file, but keeps single-line inputs tied to plain text', () => {
    const wc = fakeContents()
    const deps = defaultDeps({ clipboardHasContent: true })

    const composer = contextMenuTemplate(
      params({ isEditable: true, formControlType: 'text-area', editFlags: flags({ canPaste: false }) }),
      wc,
      deps,
    )
    expect(menuItem(composer, 'Paste').enabled).toBe(true)

    const singleLine = contextMenuTemplate(
      params({ isEditable: true, formControlType: 'input-text', editFlags: flags({ canPaste: false }) }),
      wc,
      deps,
    )
    expect(menuItem(singleLine, 'Paste').enabled).toBe(false)
  })

  it('omits Look Up on password fields or off macOS, and gates spelling suggestions on spellcheckEnabled', () => {
    const wc = fakeContents()
    const password = contextMenuTemplate(
      params({
        isEditable: true,
        formControlType: 'input-password',
        selectionText: 'secret',
        editFlags: flags({ canPaste: true }),
      }),
      wc,
      defaultDeps(),
    )
    expect(menuShape(password)).not.toContain('Look Up “secret”')

    const linuxEditable = contextMenuTemplate(
      params({ isEditable: true, formControlType: 'text-area', selectionText: 'draft' }),
      wc,
      defaultDeps({ platform: 'linux' }),
    )
    expect(menuShape(linuxEditable)).not.toContain('Look Up “draft”')

    const spellcheckOff = contextMenuTemplate(
      params({
        isEditable: true,
        formControlType: 'text-area',
        spellcheckEnabled: false,
        misspelledWord: 'teh',
        dictionarySuggestions: ['the'],
      }),
      wc,
      defaultDeps(),
    )
    expect(menuShape(spellcheckOff)).not.toContain('the')
    expect(menuShape(spellcheckOff)).not.toContain('Learn Spelling')

    const misspelled = contextMenuTemplate(
      params({
        isEditable: true,
        formControlType: 'text-area',
        spellcheckEnabled: true,
        misspelledWord: 'teh',
        dictionarySuggestions: ['the', 'ten', 'tea', 'tee', 'ted', 'extra'],
      }),
      wc,
      defaultDeps(),
    )
    expect(menuShape(misspelled).slice(0, 7)).toEqual(['the', 'ten', 'tea', 'tee', 'ted', 'Learn Spelling', '---'])
    clickMenuItem(misspelled, 'the')
    expect(wc.replaceMisspelling).toHaveBeenCalledWith('the')
    clickMenuItem(misspelled, 'Learn Spelling')
    expect(wc.addWordToSpellCheckerDictionary).toHaveBeenCalledWith('teh')
  })
})

describe('terminalMenuTemplate and wireContextMenu', () => {
  it('offers Copy, Paste and Select All for a running terminal, and disables Paste once ended', () => {
    const onCopy = vi.fn()
    const onPaste = vi.fn()
    const onSelectAll = vi.fn()

    const running = terminalMenuTemplate({
      hasSelection: true,
      running: true,
      clipboardHasText: true,
      onCopy,
      onPaste,
      onSelectAll,
    })
    expect(menuShape(running)).toEqual(['Copy', 'Paste', '---', 'Select All'])
    clickMenuItem(running, 'Copy')
    clickMenuItem(running, 'Paste')
    clickMenuItem(running, 'Select All')
    expect(onCopy).toHaveBeenCalledTimes(1)
    expect(onPaste).toHaveBeenCalledTimes(1)
    expect(onSelectAll).toHaveBeenCalledTimes(1)

    const ended = terminalMenuTemplate({
      hasSelection: false,
      running: false,
      clipboardHasText: true,
      onCopy,
      onPaste,
      onSelectAll,
    })
    expect(menuShape(ended)).toEqual(['!Copy', '!Paste', '---', 'Select All'])
  })

  it('normalizes -0, scales by zoomFactor, and validates 32-bit integer anchors', () => {
    const negZero = menuAnchor({ x: -0, y: -0 })!
    expect(Object.is(negZero.x, 0)).toBe(true)
    expect(Object.is(negZero.y, 0)).toBe(true)
    expect(menuAnchor({ x: 12, y: 34 })).toEqual({ x: 12, y: 34 })
    expect(menuAnchor({ x: 20, y: 100 }, 1.25)).toEqual({ x: 25, y: 125 })
    expect(menuAnchor({ x: 20, y: 100 }, 0)).toBeNull()
    expect(menuAnchor({ x: 2147483648, y: 0 })).toBeNull()
    expect(menuAnchor({ x: 2000000000, y: 0 }, 2)).toBeNull()
    expect(menuAnchor({ x: -2147483649, y: 0 })).toBeNull()
    expect(menuAnchor({ x: 12.5, y: 34 })).toBeNull()
    expect(menuAnchor([12, 34])).toBeNull()
    expect(menuAnchor(undefined)).toBeNull()
    expect(menuAnchor(null)).toBeNull()
  })

  it('executes WebContents menu items safely, gates clipboard reads, cancels stale async menus on navigation or crash, and skips destroyed targets', async () => {
    let contextListener: ((e: unknown, p: ContextMenuParams) => void) | null = null
    let navListener: ((d: { isMainFrame: boolean; isSameDocument: boolean }) => void) | null = null
    let goneListener: (() => void) | null = null
    let destroyed = false
    let frameDestroyed = false
    let clipboardCalls = 0
    let clipboardImpl: () => boolean | Promise<boolean> = () => false
    const fakeFrame = { routingId: 1, isDestroyed: () => frameDestroyed } as never
    const popups: { raw: MenuItemConstructorOptions[]; items: string[]; options: PopupOptions }[] = []
    const webContents = {
      isDestroyed: () => destroyed,
      on: (event: string, cb: (...args: never[]) => void) => {
        if (event === 'context-menu') contextListener = cb as typeof contextListener
        if (event === 'did-start-navigation') navListener = cb as typeof navListener
        if (event === 'render-process-gone') goneListener = cb as typeof goneListener
      },
      undo: vi.fn(),
      redo: vi.fn(),
      cut: vi.fn(),
      copy: vi.fn(),
      paste: vi.fn(),
      selectAll: vi.fn(),
      replaceMisspelling: vi.fn(),
      showDefinitionForSelection: vi.fn(),
      copyImageAt: vi.fn(),
      session: { addWordToSpellCheckerDictionary: vi.fn() },
    }
    const win = { isDestroyed: () => destroyed, webContents }

    wireContextMenu(win as never, {
      appUrl: PACKAGED_APP,
      clipboardHasContent: () => {
        clipboardCalls++
        return clipboardImpl()
      },
      writeText: () => {},
      platform: 'darwin',
      popup: (raw, options) => popups.push({ raw, items: menuShape(raw), options }),
    })

    // Empty template is suppressed without calling popup or reading the clipboard.
    contextListener!({}, params({ selectionText: '', editFlags: flags({ canCopy: false, canSelectAll: false }) }))
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(0)
    expect(clipboardCalls).toBe(0)

    // Mouse selection menu: does not read the clipboard, passes frame, and invokes real WebContents methods.
    contextListener!({}, params({ selectionText: 'abc', frame: fakeFrame, menuSourceType: 'mouse', editFlags: flags({ canCopy: true }) }))
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(1)
    expect(clipboardCalls).toBe(0)
    expect(popups[0]!.options).toEqual({ window: win, frame: fakeFrame })
    clickMenuItem(popups[0]!.raw, 'Copy')
    expect(webContents.copy).toHaveBeenCalledTimes(1)

    // Synchronous throw in clipboardHasContent falls back to !Paste rather than dropping the textarea menu.
    clipboardImpl = () => {
      throw new Error('sync clipboard failure')
    }
    contextListener!(
      {},
      params({
        x: 55,
        y: 77,
        isEditable: true,
        formControlType: 'text-area',
        spellcheckEnabled: true,
        misspelledWord: 'teh',
        dictionarySuggestions: ['the'],
        menuSourceType: 'keyboard',
        editFlags: flags({ canPaste: false }),
      }),
    )
    await new Promise((r) => setImmediate(r))
    expect(clipboardCalls).toBe(1)
    expect(popups).toHaveLength(2)
    expect(popups[1]!.options).toEqual({ window: win, x: 55, y: 77 })
    expect(popups[1]!.items).toContain('!Paste')
    clickMenuItem(popups[1]!.raw, 'Learn Spelling')
    expect(webContents.session.addWordToSpellCheckerDictionary).toHaveBeenCalledWith('teh')

    // Stale async clipboard read is preempted by a newer window or terminal menu request on the same WebContents, or
    // cancelled if a main-frame navigation or renderer crash happens before it settles.
    let clip = deferred<boolean>()
    clipboardImpl = () => clip.promise
    contextListener!({}, params({ isEditable: true, formControlType: 'text-area', editFlags: flags({ canPaste: false }) }))
    const staleClip = clip
    clipboardImpl = () => true
    contextListener!({}, params({ isEditable: true, formControlType: 'text-area', editFlags: flags({ canPaste: false }) }))
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)
    staleClip.resolve(false)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)

    clip = deferred<boolean>()
    clipboardImpl = () => clip.promise
    contextListener!({}, params({ isEditable: true, formControlType: 'text-area', editFlags: flags({ canPaste: false }) }))
    claimMenuSlot(webContents as never)
    clip.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)

    clip = deferred<boolean>()
    clipboardImpl = () => clip.promise
    contextListener!({}, params({ isEditable: true, formControlType: 'text-area', editFlags: flags({ canPaste: false }) }))
    navListener!({ isMainFrame: true, isSameDocument: false })
    clip.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)

    clip = deferred<boolean>()
    clipboardImpl = () => clip.promise
    contextListener!({}, params({ isEditable: true, formControlType: 'text-area', editFlags: flags({ canPaste: false }) }))
    goneListener!()
    clip.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)

    // Post-await frame destruction aborts popup.
    clip = deferred<boolean>()
    clipboardImpl = () => clip.promise
    contextListener!({}, params({ isEditable: true, formControlType: 'text-area', frame: fakeFrame, editFlags: flags({ canPaste: false }) }))
    frameDestroyed = true
    clip.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)

    // Post-await window destruction aborts popup, and clicking items from an earlier menu after destruction is a safe no-op.
    frameDestroyed = false
    clip = deferred<boolean>()
    clipboardImpl = () => clip.promise
    contextListener!({}, params({ isEditable: true, formControlType: 'text-area', editFlags: flags({ canPaste: false }) }))
    destroyed = true
    clip.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)
    expect(() => clickMenuItem(popups[0]!.raw, 'Copy')).not.toThrow()
    expect(webContents.copy).toHaveBeenCalledTimes(1)
  })
})
