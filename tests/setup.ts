import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'
import { setBackgroundAccess } from '../src/main/backgroundAccess'
import { setDiscovered } from '../src/shared/models'
import { registerLevels } from '../src/renderer/theme/levels'

// The theme levels, registered as main.tsx does at startup.
registerLevels()

// A fake server a test starts is detached and would outlive a killed run; it watches this pid and ends itself once this
// worker is gone (tests/fixtures/codex/fake-codex.mjs).
process.env['ORBIT_TEST_OWNER_PID'] = String(process.pid)

// A Claude transcript lookup that misses the projects folder looks in Cowork's sessions next; a test never reads the
// user's own. A test that lists Cowork sessions passes its own folder in the env it hands the code.
process.env['CLAUDE_COWORK_SESSIONS_DIR'] = '/nonexistent/orbit-test-cowork'

// Real installs, sign-ins and plugin changes refuse in tests (src/main/install/agents.ts NO_REAL_INSTALLS_ENV): a test that
// forgets to inject a fake fails instead of changing the machine (a real Claude Code install ran once, 2026-12-08).
process.env['ORBIT_TEST_NO_REAL_INSTALLS'] = '1'

// Tests get an in-memory Storage on every Node. Node 25's global localStorage stub (no methods without
// --localstorage-file) hides jsdom's, and jsdom's own stores a method assigned to it as an item, so a test cannot stub
// one to throw.
const stored = new Map<string, string>()
const memory: Storage = {
  get length() {
    return stored.size
  },
  key: (i) => [...stored.keys()][i] ?? null,
  getItem: (k) => stored.get(k) ?? null,
  setItem: (k, v) => void stored.set(k, String(v)),
  removeItem: (k) => void stored.delete(k),
  clear: () => stored.clear(),
}
Object.defineProperty(globalThis, 'localStorage', { value: memory, configurable: true })

// globals are off, so Testing Library cannot register its own cleanup. localStorage holds per-viewer board choices (the
// host filter); each test starts from none. A test that holds a folder back from background work (setBackgroundAccess)
// lets every path through again for the next. The model catalog goes back to the built-in list, whatever a test (or a
// ModelsProvider it rendered) discovered.
afterEach(() => {
  cleanup()
  localStorage.clear()
  setBackgroundAccess(() => true, () => true)
  setDiscovered({})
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
