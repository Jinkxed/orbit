import { contextBridge, ipcRenderer } from 'electron'
import { parsePluginEntry, PLUGIN_ENTRY, PLUGIN_READY } from '../shared/plugins/bridge'
import type { PluginApi, PluginViewEntry } from '../shared/plugins/manifest'

// The main/preload TypeScript project uses Node's platform libraries.
interface PluginScriptElement { src: string }
declare const window: {
  addEventListener(type: 'DOMContentLoaded', callback: () => void, options: { once: boolean }): void
}
declare const document: {
  createElement(tag: 'script'): PluginScriptElement
  head: { append(script: PluginScriptElement): void }
}

if (process.isMainFrame) {
  // Peer connections can create sockets independently of fetch and the page's connect-src policy.
  contextBridge.executeInMainWorld({
    func: () => {
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
        Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false })
      }
    },
  })

  let latest: PluginViewEntry | undefined
  let receive: ((entry: PluginViewEntry) => void) | undefined
  ipcRenderer.on(PLUGIN_ENTRY, (_event, input: unknown) => {
    const entry = parsePluginEntry(input)
    if (!entry) return
    latest = entry
    receive?.(entry)
  })

  const api: PluginApi = {
    views: {
      onOpen(callback) {
        if (typeof callback !== 'function') throw new TypeError('Expected an entry receiver')
        receive = callback
        if (latest) callback(latest)
        return () => {
          if (receive === callback) receive = undefined
        }
      },
    },
  }
  contextBridge.exposeInMainWorld('orbitPlugin', api)
  // After commit, once the page has registered its receiver. A destroyed or unregistered frame gets no entries.
  window.addEventListener('DOMContentLoaded', () => {
    void ipcRenderer.invoke(PLUGIN_READY).then(() => {
      const script = document.createElement('script')
      script.src = '/entry.js'
      document.head.append(script)
    }).catch(() => {})
  }, { once: true })
}
