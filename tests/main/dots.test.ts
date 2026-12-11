import { describe, expect, it } from 'vitest'
import { dotBitmap } from '../../src/main/menuBar/dots'

/** The BGRA pixel at x, y of a `size`-wide bitmap. */
const pixel = (buf: Buffer, size: number, x: number, y: number) => {
  const i = (y * size + x) * 4
  return { b: buf[i], g: buf[i + 1], r: buf[i + 2], a: buf[i + 3] }
}

describe('dotBitmap', () => {
  it('draws a dot of the color, opaque at its center and clear at its corners, as BGRA', () => {
    const buf = dotBitmap(20, '#f59e0b')
    expect(buf).toHaveLength(20 * 20 * 4)
    expect(pixel(buf, 20, 10, 10)).toEqual({ r: 0xf5, g: 0x9e, b: 0x0b, a: 255 })
    expect(pixel(buf, 20, 0, 0)).toEqual({ r: 0, g: 0, b: 0, a: 0 })
    expect(pixel(buf, 20, 19, 19).a).toBe(0)
  })

  it('draws nothing for a clear dot (null), every pixel clear', () => {
    const buf = dotBitmap(20, null)
    expect(buf).toHaveLength(20 * 20 * 4)
    expect(buf.every((byte) => byte === 0)).toBe(true)
  })

  it('antialiases its edge with premultiplied partial coverage', () => {
    const buf = dotBitmap(20, '#ffffff')
    const alphas = Array.from({ length: 20 }, (_, x) => pixel(buf, 20, x, 10).a!)
    const partial = alphas.filter((a) => a > 0 && a < 255)
    expect(partial.length).toBeGreaterThan(0)
    for (let x = 0; x < 20; x++) {
      const p = pixel(buf, 20, x, 10)
      expect(p.r).toBe(p.a)
    }
  })
})
