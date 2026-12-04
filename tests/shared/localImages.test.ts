import { describe, expect, it } from 'vitest'
import { isLocalImageHref, LOCAL_IMAGE_SCHEME, localImageType, localImageUrl, requestedLocalImage } from '../../src/shared/localImages'

describe('localImageType', () => {
  it('names the image type of an image extension, in any case', () => {
    expect(localImageType('/a/chart.png')).toBe('image/png')
    expect(localImageType('Shot.JPG')).toBe('image/jpeg')
    expect(localImageType('b.jpeg')).toBe('image/jpeg')
    expect(localImageType('icon.svg')).toBe('image/svg+xml')
    expect(localImageType('x.webp')).toBe('image/webp')
    expect(localImageType('x.avif')).toBe('image/avif')
  })

  it('is null for any other name', () => {
    for (const name of ['notes.txt', 'a.png.txt', 'png', 'a.png/', 'archive.tiff', 'noext', '', 'a.toString', 'a.constructor']) {
      expect(localImageType(name), name).toBeNull()
    }
  })
})

describe('isLocalImageHref', () => {
  it('takes an absolute, ~/, file: or relative link to an image, past a line, query or fragment', () => {
    for (const href of [
      '/Users/chad/out/chart.png',
      '~/Desktop/shot.jpg',
      'file:///tmp/a.webp',
      'out/render.svg',
      './a.gif',
      '/a.png:12',
      '/a.png?raw=1',
      '/a.png#top',
      '  /a.png  ',
    ]) {
      expect(isLocalImageHref(href), href).toBe(true)
    }
  })

  it('refuses a web image, another scheme, an anchor and a file that is no image', () => {
    for (const href of [
      'https://x.example/a.png',
      'http://127.0.0.1/a.png',
      'data:image/png;base64,AAAA',
      'orbit-file://image/?href=/a.png',
      'mailto:a.png',
      '#a.png',
      '/a/notes.md',
      '/a/png',
      '/a.png.txt',
      '',
    ]) {
      expect(isLocalImageHref(href), href).toBe(false)
    }
  })
})

describe('localImageUrl and requestedLocalImage', () => {
  it('round-trip a link and its folder, whatever characters they hold', () => {
    for (const [href, folder] of [
      ['/Users/chad/out/chart.png', null],
      ['out/plot.svg', '~/work/vale'],
      ['My Renders/a & b +1=2;.png', '/Users/chad/Q3 100% done & #2?'],
      ['out/a b.png?v=2#x', '/repo'],
      ['~/Desktop/Screen Shot 2026-12-04 at 9.41.12 AM.png', null],
      ['file:///Users/chad/My%20Notes/a.png', null],
      ['日本/画像.png', '/tmp/résumé'],
      ['src/a.png#L12', '/repo'],
    ] as const) {
      const url = localImageUrl(href, folder)
      expect(url.startsWith(`${LOCAL_IMAGE_SCHEME}://image/?`), url).toBe(true)
      expect(requestedLocalImage(url)).toEqual({ href, folder })
    }
  })

  it('carries no folder when there is none or it is empty', () => {
    expect(requestedLocalImage(localImageUrl('/a.png', null))).toEqual({ href: '/a.png', folder: null })
    expect(requestedLocalImage(localImageUrl('/a.png', ''))).toEqual({ href: '/a.png', folder: null })
  })

  it('is null for any other URL', () => {
    const href = encodeURIComponent('/a.png')
    for (const url of [
      `orbit-attachment://image/?href=${href}`,
      `https://image/?href=${href}`,
      `orbit-file://other/?href=${href}`,
      `orbit-file://image/sub?href=${href}`,
      `orbit-file://image/?href=${href}#x`,
      'orbit-file://image/',
      'orbit-file://image/?href=',
      'orbit-file://image/?folder=%2Ftmp',
      `orbit-file://image/?href=${encodeURIComponent('/a/notes.txt')}`,
      `orbit-file://image/?href=${encodeURIComponent('https://x/a.png')}`,
      'not a url',
      '',
    ]) {
      expect(requestedLocalImage(url), url).toBeNull()
    }
  })
})
