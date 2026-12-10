// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Every scroller is the containing block of what it holds. Visually hidden labels (VisuallyHidden, Button's srOnly) are
 * absolutely positioned at their static position; inside a scroller that is not positioned, a label scrolled out of it
 * is placed against an ancestor past its clip: a pinned row's scrolled-out tab widened the whole window, and a label far
 * down a thread gave the view's outer scroller a scroll that carried the thread's top row away (TOOL-98). Keeping their
 * static position means a screen reader or find in page that scrolls to a label lands by its content. jsdom lays
 * nothing out, so this reads every rule that scrolls, in the renderer and the design system.
 */
const ROOT = resolve(__dirname, '../..')
const cssFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith('.css') ? [join(dir, e.name)] : [],
  )

/** Scrollers positioned by a class they are paired with in the markup, which a rule-by-rule read cannot see. */
const POSITIONED_ELSEWHERE = new Set([
  // Dialog.Content, fixed by dialog.module.css's .content beside it (SendDialog.tsx); positioning it here would un-fix it.
  'src/renderer/foryou/SendDialog.module.css .content',
  // The shift sheet's Dialog.Content, fixed the same way (ShiftSheet.tsx).
  'src/renderer/shifts/ShiftSheet.module.css .content',
])

const SCROLLS =/overflow(?:-[xy])?\s*:\s*(?:auto|scroll)/
const POSITIONED = /(?:^|[;\s])position\s*:\s*(?:relative|absolute|fixed|sticky)/

const scrollers = ['src/renderer', 'src/design-system'].flatMap((dir) =>
  cssFiles(resolve(ROOT, dir)).flatMap((file) => {
    const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim(), body: m[2]! }))
    const positioned = new Set(rules.filter((r) => POSITIONED.test(r.body)).map((r) => r.selector))
    return rules
      .filter((r) => SCROLLS.test(r.body))
      .map((r) => {
        const name = `${relative(ROOT, file)} ${r.selector}`
        // A state of a positioned scroller (`.main[data-fill]`) is positioned by its base rule.
        const contained = positioned.has(r.selector) || positioned.has(r.selector.replace(/\[[^\]]*\]$/, '')) || POSITIONED_ELSEWHERE.has(name)
        return { name, contained }
      })
  }),
)

describe('scrollers contain their visually hidden labels', () => {
  it('finds the scrollers', () => {
    expect(scrollers.map((s) => s.name)).toEqual(
      expect.arrayContaining(['src/renderer/tabs/PinnedRow.module.css .row', 'src/renderer/thread/ThreadView.module.css .scroll']),
    )
  })

  it.each(scrollers.map((s) => [s.name, s.contained] as const))('%s is positioned', (_name, contained) => {
    expect(contained).toBe(true)
  })
})
