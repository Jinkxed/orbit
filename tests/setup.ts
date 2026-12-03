import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'
import { setBackgroundAccess } from '../src/main/backgroundAccess'
import { registerLevels } from '../src/renderer/theme/levels'

// The theme levels, registered as main.tsx does at startup.
registerLevels()

// A fake server a test starts is detached and would outlive a killed run; it watches this pid and ends itself once this
// worker is gone (tests/fixtures/codex/fake-codex.mjs).
process.env['ORBIT_TEST_OWNER_PID'] = String(process.pid)

// globals are off, so Testing Library cannot register its own cleanup.
// Node 25 defines a global localStorage stub (no methods without --localstorage-file) that hides jsdom's; Electron's
// renderer has a real one. Tests get an in-memory Storage instead.
if (typeof globalThis.localStorage?.clear !== 'function') {
  const data = new Map<string, string>()
  const memory: Storage = {
    get length() {
      return data.size
    },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
    clear: () => data.clear(),
  }
  Object.defineProperty(globalThis, 'localStorage', { value: memory, configurable: true })
}

// localStorage holds per-viewer board choices (the host filter); each test starts from none. A test that holds a
// folder back from background work (setBackgroundAccess) lets every path through again for the next.
afterEach(() => {
  cleanup()
  localStorage.clear()
  setBackgroundAccess(() => true, () => true)
})

// jsdom has no ResizeObserver; design-system menus and sliding highlights observe size.
if (!('ResizeObserver' in globalThis)) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
}

// jsdom has no scrollIntoView; the design-system DropdownSelect scrolls its active row into view.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
