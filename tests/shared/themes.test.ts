import { describe, expect, it } from 'vitest'
import { checkThemeDef, checkThemeFile, checkWindowGround, parseAppearance } from '../../src/shared/themes'

const ink = { id: 'ink', label: 'Ink', level: 'text', kind: 'dark', data: { '--text-heading': '#fff' } }

describe('parseAppearance', () => {
  it('reads unset as no choices, and keeps only known levels with an id', () => {
    expect(parseAppearance(null)).toEqual({})
    expect(parseAppearance('{"color":"slate","text":"","icon":3,"sound":"x"}')).toEqual({ color: 'slate' })
  })
  it('throws on a row that is not a JSON object, so the setting can say so', () => {
    expect(() => parseAppearance('slate')).toThrow()
    expect(() => parseAppearance('["slate"]')).toThrow('Appearance is not an object')
  })
})

describe('checkThemeFile', () => {
  it('reads one theme or an array covering several levels', () => {
    expect(checkThemeFile(JSON.stringify(ink))).toEqual([ink])
    const icons = { id: 'seti', label: 'Seti', level: 'icon', data: { '.ts': 'typescript' } }
    expect(checkThemeFile(JSON.stringify([ink, icons]))).toEqual([ink, icons])
  })
  it('says why a file is rejected', () => {
    expect(() => checkThemeFile('{')).toThrow(/^not valid JSON/)
    expect(() => checkThemeFile('[]')).toThrow('holds no themes')
    expect(() => checkThemeDef({ ...ink, level: 'sound' })).toThrow('unknown level "sound"')
    expect(() => checkThemeDef({ ...ink, id: 'Bad Id' })).toThrow('is not lowercase letters')
    expect(() => checkThemeDef({ ...ink, label: ' ' })).toThrow('has no label')
    expect(() => checkThemeDef({ ...ink, kind: 'dim' })).toThrow('kind must be light or dark')
    expect(() => checkThemeDef({ ...ink, level: 'color', kind: undefined })).toThrow('color theme "ink" needs a kind')
    expect(() => checkThemeDef({ ...ink, data: { '--x': 1 } })).toThrow('"--x" is not a string')
    expect(() => checkThemeDef({ ...ink, data: { color: 'red' } })).toThrow('"color" is not a CSS custom property')
    expect(() => checkThemeDef({ ...ink, data: [] })).toThrow('data is not an object')
    // A text theme colors only the thread viewer: an app token would restyle the whole window.
    expect(() => checkThemeDef({ ...ink, data: { '--fg-primary': 'red' } })).toThrow('"--fg-primary" is not a text theme variable')
    // The design system's Text reads --text-color: a text theme must not reach it.
    expect(() => checkThemeDef({ ...ink, data: { '--text-color': 'red' } })).toThrow('"--text-color" is not a text theme variable')
    expect(checkThemeDef({ ...ink, level: 'color', data: { '--fg-primary': 'red' } }).data).toEqual({ '--fg-primary': 'red' })
  })
})

describe('checkWindowGround', () => {
  it('takes a kind and a color, nothing else', () => {
    expect(checkWindowGround({ kind: 'light', background: 'rgb(255, 255, 255)' })).toEqual({ kind: 'light', background: 'rgb(255, 255, 255)' })
    expect(() => checkWindowGround({ kind: 'dim', background: '#fff' })).toThrow()
    expect(() => checkWindowGround({ kind: 'dark', background: 'url(x)' })).toThrow()
  })
})

it('stores a conversation layout separately from the palettes and does not load layout code from files', () => {
  expect(parseAppearance('{"conversation":"trace","color":"light"}')).toEqual({ conversation: 'trace', color: 'light' })
  expect(parseAppearance('{"timestamps":"off"}')).toEqual({ timestamps: 'off' })
  expect(() => checkThemeDef({ ...ink, level: 'timestamps' })).toThrow('conversation styles are built in')
  expect(() => checkThemeDef({ ...ink, level: 'conversation' })).toThrow('conversation styles are built in')
})
