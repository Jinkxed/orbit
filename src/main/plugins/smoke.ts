import { readFile } from 'node:fs/promises'
import type { BrowserWindow } from 'electron'
import { openPluginView } from './runtime'

/** Loads the locally built v1 example during an explicitly requested, disposable Orbit smoke run. */
export async function smokePluginView(win: BrowserWindow, fixture: string): Promise<boolean> {
  const source = { repositoryId: 'fixture', ownerId: 'fixture', pluginId: 'session-shortcut' }
  const guest = openPluginView(win, { source, name: 'Session shortcut', code: await readFile(fixture) })
  try {
    await guest.loaded
    if (!guest.deliver(source, { kind: 'tab', theme: {} })) return false
    return await guest.view.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const passed = () => document.querySelector('h1')?.textContent === 'Session shortcut' &&
          (document.querySelector('p')?.textContent ?? '').includes('conversation on Home') &&
          typeof window.orbitPlugin?.views.onOpen === 'function' &&
          typeof window.orbit === 'undefined' &&
          typeof window.require === 'undefined' &&
          typeof window.RTCPeerConnection === 'undefined'
        const observer = new MutationObserver(() => { if (passed()) finish(true) })
        const timer = setTimeout(() => finish(false), 4000)
        const finish = (result) => { clearTimeout(timer); observer.disconnect(); resolve(result) }
        if (passed()) finish(true)
        else observer.observe(document.body, { childList: true, subtree: true, characterData: true })
      })
    `) === true
  } finally {
    guest.dispose()
  }
}
