import { describe, expect, it, vi } from 'vitest'
import { continueList } from '../../src/renderer/composer/keys'

describe('list continuation in a full composer', () => {
  // jsdom has no native editing commands or layout. Model ten visible lines and
  // Chromium inserting a marker without moving the scroll position.
  function composer(suffix: string) {
    const doc = document.implementation.createHTMLDocument()
    const box = doc.createElement('textarea')
    const before = 'Notes\n'.repeat(11) + '3. Review the outline'
    box.value = before + suffix
    box.setSelectionRange(before.length, before.length)
    box.style.lineHeight = '24px'
    box.style.padding = '4px'
    box.scrollTop = 48
    box.getBoundingClientRect = () => new DOMRect(0, 0, 700, 248)
    Object.defineProperties(box, {
      clientHeight: { value: 248 },
      scrollHeight: { get: () => box.value.split('\n').length * 24 + 8 },
    })
    doc.execCommand = (_command, _showUI, text = '') => {
      box.setRangeText(text, box.selectionStart, box.selectionEnd, 'end')
      return true
    }
    return box
  }

  it('scrolls to the new last item before another keystroke', () => {
    const box = composer('')
    expect(continueList(box)).toBe(true)
    expect(box.value.endsWith('\n4. ')).toBe(true)
    expect(box.scrollTop).toBe(72)
  })

  it('scrolls only one line when more text follows the new item', () => {
    const box = composer('\nMore notes\nFinal step')
    const disconnect = vi.fn()
    const createValueRange = vi.fn(() => ({ getBoundingClientRect: () => new DOMRect(0, 247, 0, 18), disconnect }))
    Object.assign(box, { createValueRange })
    expect(continueList(box)).toBe(true)
    expect(createValueRange).toHaveBeenCalledWith(box.selectionStart, box.selectionStart)
    expect(disconnect).toHaveBeenCalledOnce()
    expect(box.scrollTop).toBe(72)
  })
})
