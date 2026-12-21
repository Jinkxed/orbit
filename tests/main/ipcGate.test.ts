// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { fromOrbit } from '../../src/main/ipcGate'
import { OLD_FILE_PAGE, ORBIT_PAGE, orbitEvent } from './orbitEvent'

/** An IPC event from the main frame of a page at `url`. */
function eventFrom(url: string) {
  const event = orbitEvent()
  event.senderFrame.url = url
  return event
}

describe('IPC from Orbit’s page', () => {
  it('accepts a call from the main frame of the page on Orbit’s scheme (orbit-app://orbit/index.html)', () => {
    expect(fromOrbit(orbitEvent() as never)).toBe(true)
    expect(fromOrbit(eventFrom(`${ORBIT_PAGE}#board`) as never)).toBe(true)
  })

  it('refuses a call from the old file: page, and from any other local file', () => {
    expect(fromOrbit(eventFrom(OLD_FILE_PAGE) as never)).toBe(false)
    expect(fromOrbit(eventFrom('file:///Users/example/Downloads/page.html') as never)).toBe(false)
    expect(fromOrbit(eventFrom('orbit-app://other/index.html') as never)).toBe(false)
    expect(fromOrbit(eventFrom('orbit-app://orbit/assets/index-abc.css') as never)).toBe(false)
  })
})
