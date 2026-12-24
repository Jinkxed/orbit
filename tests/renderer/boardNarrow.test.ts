// @vitest-environment node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The Home board fits four 200px columns without a sideways scroll. jsdom lays nothing out, so this reads the rules
 * that keep a card's parts inside their track; the measurement behind them (the board's scrollWidth against its
 * clientWidth at 1000 to 1440 wide) is in the change that added them. Each part below once forced its column wider than
 * its 1fr track, or ran under the card's icons, in a window under about 1100px wide.
 */
const read = (file: string) => readFileSync(resolve(__dirname, '../../src/renderer/board', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

/** The declarations of the rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): string {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1]!.trim() === selector)
  if (!found) throw new Error(`no rule ${selector}`)
  return found[2]!
}

const board = read('Board.module.css')
const side = read('sideSessions.module.css')

describe('board cards stay inside their column track', () => {
  it('keeps the grid width steady through the Done animation and folded count changes', () => {
    expect(rule(board, '.board')).toMatch(/overflow-y:\s*hidden/)
    expect(rule(board, '.folded')).toMatch(/^\s*width:\s*var\(--size-height-standard-xs\)/m)
  })

  it('reserves room for the scrollbar before side sessions expand', () => {
    expect(rule(read('../App.module.css'), '.boardScroll:has(> [data-home-board])')).toMatch(/scrollbar-gutter:\s*stable/)
  })

  it('keeps a title line within the button or row that holds it (the "Waiting on you in X" line sized at its full text)', () => {
    expect(rule(board, '.titleLine')).toMatch(/max-width:\s*100%/)
  })

  it("wraps a card's foot line, and keeps its text a few characters wide, rather than running under the icons", () => {
    expect(rule(board, '.foot')).toMatch(/flex-wrap:\s*wrap/)
    expect(rule(board, '.meta')).toMatch(/min-width:\s*10ch/)
  })

  it("wraps a side session's row, and keeps its title a few characters wide, rather than squeezing it to nothing", () => {
    expect(rule(side, '.row')).toMatch(/flex-wrap:\s*wrap/)
    expect(rule(side, '.title')).toMatch(/min-width:\s*4ch/)
    expect(rule(side, '.actions')).toMatch(/margin-left:\s*auto/)
  })
})
