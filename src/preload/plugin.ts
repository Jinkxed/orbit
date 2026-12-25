import { pluginProjectCalls } from './pluginCards'
import { contextBridge, ipcRenderer } from 'electron'
import { parsePluginEntry, PLUGIN_ENTRY, PLUGIN_READY } from '../shared/plugins/bridge'
import type { PluginApi, PluginViewEntry } from '../shared/plugins/manifest'

// The main/preload TypeScript project uses Node's platform libraries.
interface PluginScriptElement { src: string }
declare const window: {
  addEventListener(type: 'click' | 'keydown', callback: (event: { isTrusted: boolean }) => void, capture: boolean): void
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
  if (process.argv.includes('--orbit-projects-guest')) {
    let gesture = 0
    for (const type of ['click','keydown'] as const) window.addEventListener(type, event => {
      if (event.isTrusted) gesture = Date.now() + 15000
    }, true)
    api.extensions = {
      setLabels: labels => ipcRenderer.invoke('orbit-plugin:projects', 'labels', { format: 'session', labels }),
    }
    const call = pluginProjectCalls((method, input) => ipcRenderer.invoke('orbit-plugin:projects', method, input))
    api.projects = {
      async call(method: string, input?: unknown) {
        if (typeof method !== 'string') throw new Error('denied')
        if (['beginContext','external','open','close','changeConnection'].includes(method)) {
          if (gesture < Date.now()) throw new Error(method === 'changeConnection' ? 'gesture expired' : 'denied')
          gesture = 0
        }
        return call(method, input)
      },
    }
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
