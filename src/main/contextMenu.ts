/**
 * Native context menus for Orbit's windows and terminals. Electron shows no menu on a right-click unless main builds
 * one; custom in-page menus (pinned tabs, todo rows, dropdown menus, terminals) call preventDefault() on contextmenu so
 * Chromium does not emit context-menu for them.
 *
 * Electron-free (type imports only): main passes Menu and clipboard in, and tests drive the templates directly.
 */
import type { BrowserWindow, ContextMenuParams, MenuItemConstructorOptions, PopupOptions, WebContents } from 'electron'
import { isRecord } from '../shared/guards'
import { cap } from '../shared/untrusted'
import { httpUrl, linkKind } from '../shared/urls'

/** Longest selection shown in "Look Up", in Unicode code points. */
const LOOK_UP_MAX = 24
/** Most spelling suggestions offered before Learn Spelling. */
const MAX_SUGGESTIONS = 5
const INT32_MIN = -2147483648
const INT32_MAX = 2147483647
const WS = /\s/

/** The WebContents editing and lookup actions a window's context menu triggers. */
export interface MenuContents {
  undo(): void
  redo(): void
  cut(): void
  copy(): void
  paste(): void
  selectAll(): void
  replaceMisspelling(word: string): void
  addWordToSpellCheckerDictionary(word: string): void
  showDefinitionForSelection(): void
  copyImageAt(x: number, y: number): void
}

export interface ContextMenuDeps {
  /** The window's own renderer URL, so relative hrefs Chromium resolved against a dev server are not offered as links. */
  appUrl: string
  /** Whether the clipboard holds anything at all (text, image or file), for composer textareas that attach pasted files. */
  clipboardHasContent?: boolean
  writeText(text: string): void
  platform?: NodeJS.Platform
}

export interface TerminalMenuOptions {
  hasSelection: boolean
  running: boolean
  clipboardHasText: boolean
  onCopy(): void
  onPaste(): void
  onSelectAll(): void
}

function menuContents(contents: WebContents): MenuContents {
  const live =
    <T extends unknown[]>(fn: (...args: T) => void) =>
    (...args: T) => {
      if (!contents.isDestroyed()) fn(...args)
    }
  return {
    undo: live(() => contents.undo()),
    redo: live(() => contents.redo()),
    cut: live(() => contents.cut()),
    copy: live(() => contents.copy()),
    paste: live(() => contents.paste()),
    selectAll: live(() => contents.selectAll()),
    replaceMisspelling: live((word: string) => contents.replaceMisspelling(word)),
    addWordToSpellCheckerDictionary: live((word: string) => {
      contents.session.addWordToSpellCheckerDictionary(word)
    }),
    showDefinitionForSelection: live(() => contents.showDefinitionForSelection()),
    copyImageAt: live((x: number, y: number) => contents.copyImageAt(x, y)),
  }
}

/**
 * True when `url` shares the HTTP(S) origin of Orbit's own dev renderer (`http://localhost:5173/...`), which happens
 * when Chromium resolves a relative or root-relative href in Markdown against the renderer page.
 */
export function isAppOriginUrl(url: string, appUrl: string): boolean {
  const app = httpUrl(appUrl)
  return app !== null && httpUrl(url)?.origin === app.origin
}

/**
 * The URL a link's context-menu Copy Link item copies: a web or supported Orbit URL, or null
 * otherwise. Local and relative `file:` hrefs are intentionally excluded because Chromium resolves relative `<a href>`
 * paths (including `../...`) against `index.html`, making them indistinguishable from explicit `file://` URLs.
 */
export function copyableLink(linkURL: string, appUrl: string): string | null {
  if (!linkURL || isAppOriginUrl(linkURL, appUrl)) return null
  const kind = linkKind(linkURL)
  return kind === 'web' || kind === 'session' || kind === 'orbit-object' ? linkURL : null
}

/**
 * macOS's "Look Up" label for `selectionText`, collapsed to one short line; null for blank text. Scans only enough code
 * points to reach LOOK_UP_MAX + 1 so multi-megabyte selections are never copied or split in full.
 */
export function lookUpLabel(selectionText: string): string | null {
  const chars: string[] = []
  let space = false
  for (const ch of selectionText) {
    if (WS.test(ch)) {
      space = chars.length > 0
      continue
    }
    if (space) {
      chars.push(' ')
      space = false
    }
    chars.push(ch)
    if (chars.length > LOOK_UP_MAX) break
  }
  return chars.length > 0 ? `Look Up “${cap(chars.join(''), LOOK_UP_MAX)}”` : null
}

/** Joins non-empty item groups with a single separator between adjacent groups. */
function joinGroups(groups: MenuItemConstructorOptions[][]): MenuItemConstructorOptions[] {
  const out: MenuItemConstructorOptions[] = []
  for (const group of groups) {
    if (group.length === 0) continue
    if (out.length > 0) out.push({ type: 'separator' })
    out.push(...group)
  }
  return out
}

/** Builds the native context-menu template for a right-click on a window's webContents; empty when nothing applies. */
export function contextMenuTemplate(
  params: Pick<
    ContextMenuParams,
    | 'x'
    | 'y'
    | 'linkURL'
    | 'mediaType'
    | 'hasImageContents'
    | 'isEditable'
    | 'selectionText'
    | 'misspelledWord'
    | 'dictionarySuggestions'
    | 'formControlType'
    | 'spellcheckEnabled'
    | 'editFlags'
  >,
  contents: MenuContents,
  deps: ContextMenuDeps,
): MenuItemConstructorOptions[] {
  const platform = deps.platform ?? process.platform

  if (params.isEditable) {
    const spelling: MenuItemConstructorOptions[] =
      params.spellcheckEnabled && params.misspelledWord
        ? [
            ...params.dictionarySuggestions.slice(0, MAX_SUGGESTIONS).map(
              (word): MenuItemConstructorOptions => ({
                label: word,
                click: () => contents.replaceMisspelling(word),
              }),
            ),
            {
              label: 'Learn Spelling',
              click: () => contents.addWordToSpellCheckerDictionary(params.misspelledWord),
            },
          ]
        : []

    const lookUp =
      platform === 'darwin' && params.formControlType !== 'input-password' ? lookUpLabel(params.selectionText) : null
    const lookupGroup: MenuItemConstructorOptions[] = lookUp
      ? [{ label: lookUp, click: () => contents.showDefinitionForSelection() }]
      : []

    // Composer textareas accept pasted images and files through their paste listener even when no plain text is on the clipboard.
    const canPaste = params.editFlags.canPaste || (params.formControlType === 'text-area' && Boolean(deps.clipboardHasContent))

    return joinGroups([
      spelling,
      lookupGroup,
      [
        { label: 'Undo', enabled: params.editFlags.canUndo, click: () => contents.undo() },
        { label: 'Redo', enabled: params.editFlags.canRedo, click: () => contents.redo() },
      ],
      [
        { label: 'Cut', enabled: params.editFlags.canCut, click: () => contents.cut() },
        { label: 'Copy', enabled: params.editFlags.canCopy, click: () => contents.copy() },
        { label: 'Paste', enabled: canPaste, click: () => contents.paste() },
      ],
      [{ label: 'Select All', enabled: params.editFlags.canSelectAll, click: () => contents.selectAll() }],
    ])
  }

  const hasSelection = params.selectionText.length > 0 && params.editFlags.canCopy
  const lookUp = platform === 'darwin' && hasSelection ? lookUpLabel(params.selectionText) : null
  const link = copyableLink(params.linkURL, deps.appUrl)
  const hasImage = params.mediaType === 'image' && params.hasImageContents

  if (!hasSelection && !link && !hasImage && !params.editFlags.canSelectAll) return []

  const targetGroup: MenuItemConstructorOptions[] = [
    ...(link ? [{ label: 'Copy Link', click: () => deps.writeText(link) }] : []),
    ...(hasImage ? [{ label: 'Copy Image', click: () => contents.copyImageAt(params.x, params.y) }] : []),
  ]

  return joinGroups([
    lookUp ? [{ label: lookUp, click: () => contents.showDefinitionForSelection() }] : [],
    targetGroup,
    [{ label: 'Copy', enabled: hasSelection, click: () => contents.copy() }],
    params.editFlags.canSelectAll ? [{ label: 'Select All', click: () => contents.selectAll() }] : [],
  ])
}

/** Builds the native context-menu template for an xterm terminal panel. */
export function terminalMenuTemplate(opts: TerminalMenuOptions): MenuItemConstructorOptions[] {
  return [
    { label: 'Copy', enabled: opts.hasSelection, click: () => opts.onCopy() },
    { label: 'Paste', enabled: opts.running && opts.clipboardHasText, click: () => opts.onPaste() },
    { type: 'separator' },
    { label: 'Select All', click: () => opts.onSelectAll() },
  ]
}

const isInt32 = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= INT32_MIN && v <= INT32_MAX

/**
 * Signed 32-bit whole-pixel window coordinates for a keyboard-opened menu (scaled by `zoomFactor` when converting CSS
 * pixels from the renderer); null when absent or out of range so macOS places it at the pointer. `+ 0` normalizes `-0`
 * (which structured clone sends as a double that fails Electron's int32 check).
 */
export function menuAnchor(anchor: unknown, zoomFactor = 1): { x: number; y: number } | null {
  if (!isRecord(anchor) || !Number.isFinite(zoomFactor) || zoomFactor <= 0) return null
  const { x, y } = anchor
  if (!isInt32(x) || !isInt32(y)) return null
  const sx = Math.round(x * zoomFactor) + 0
  const sy = Math.round(y * zoomFactor) + 0
  return isInt32(sx) && isInt32(sy) ? { x: sx, y: sy } : null
}

export interface WireWindowMenuDeps extends Omit<ContextMenuDeps, 'clipboardHasContent'> {
  clipboardHasContent(): boolean | Promise<boolean>
  popup(template: MenuItemConstructorOptions[], options: PopupOptions): void
}

async function safeClipboard(read: () => boolean | Promise<boolean>): Promise<boolean> {
  try {
    return await read()
  } catch {
    return false
  }
}

const pendingMenuSeq = new WeakMap<object, number>()

/**
 * Claims the latest context-menu slot on `contents` and returns whether this slot is still current: invalidated by a
 * newer menu request (window or terminal) on the same WebContents, a main-frame navigation, or a renderer exit.
 */
export function claimMenuSlot(contents: Pick<WebContents, 'on'>): () => boolean {
  const prev = pendingMenuSeq.get(contents)
  if (prev === undefined) {
    const bump = () => pendingMenuSeq.set(contents, (pendingMenuSeq.get(contents) ?? 0) + 1)
    contents.on('render-process-gone', bump)
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) bump()
    })
  }
  const mine = (prev ?? 0) + 1
  pendingMenuSeq.set(contents, mine)
  return () => pendingMenuSeq.get(contents) === mine
}

/** Populates and opens the native context menu whenever `win.webContents` emits `context-menu`. */
export function wireContextMenu(win: BrowserWindow, deps: WireWindowMenuDeps): void {
  const contents = menuContents(win.webContents)
  win.webContents.on('context-menu', (_event, params) => {
    const isCurrent = claimMenuSlot(win.webContents)
    const hadFrame = params.frame !== null
    void (async () => {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return
      const needsClipboard = params.isEditable && params.formControlType === 'text-area' && !params.editFlags.canPaste
      const clipboardHasContent = needsClipboard ? await safeClipboard(() => deps.clipboardHasContent()) : false
      if (!isCurrent() || win.isDestroyed() || win.webContents.isDestroyed()) return
      const rawFrame = params.frame
      if (hadFrame && (!rawFrame || rawFrame.isDestroyed?.())) return
      const template = contextMenuTemplate(params, contents, { ...deps, clipboardHasContent })
      if (template.length === 0) return
      const anchor = params.menuSourceType === 'keyboard' ? menuAnchor({ x: params.x, y: params.y }) : null
      deps.popup(template, {
        window: win,
        ...(rawFrame ? { frame: rawFrame } : {}),
        ...(anchor ?? {}),
      })
    })().catch(() => {})
  })
}
