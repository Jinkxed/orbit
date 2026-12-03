import { describe, expect, it } from 'vitest'
import { errorMessage } from '../../src/shared/errors'
import { findModel, modelLabel } from '../../src/shared/models'
import { firstTargetString, TOOL_TARGET_KEYS } from '../../src/shared/toolTarget'

describe('firstTargetString', () => {
  it('returns the first non-empty string in key order', () => {
    expect(firstTargetString({ file_path: '/a', command: 'ls' })).toBe('ls')
    expect(firstTargetString({ command: '', path: '/p', pattern: '*.ts' })).toBe('/p')
    expect(firstTargetString({ url: 'https://x.dev', path: '/p' })).toBe('https://x.dev')
  })

  it('returns null for no match, non-strings, or no input', () => {
    expect(firstTargetString({ description: 'only this' })).toBeNull()
    expect(firstTargetString({ command: 42 })).toBeNull()
    expect(firstTargetString(undefined)).toBeNull()
    expect(firstTargetString('command')).toBeNull()
  })

  it('takes extra keys after the defaults', () => {
    expect(firstTargetString({ description: 'Explore' }, [...TOOL_TARGET_KEYS, 'description'])).toBe('Explore')
    expect(firstTargetString({ query: 'q', description: 'd' }, [...TOOL_TARGET_KEYS, 'description'])).toBe('q')
  })
})

describe('errorMessage', () => {
  it('uses the Error message, else the fallback, else the value as text', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage('plain')).toBe('plain')
    expect(errorMessage({ code: 1 }, 'Could not save')).toBe('Could not save')
    expect(errorMessage(new Error('boom'), 'Could not save')).toBe('boom')
  })

  it("strips Electron's remote-method prefix so the main process message shows alone", () => {
    expect(errorMessage(new Error("Error invoking remote method 'orbit:runs:start': Error: A file changed since the preview. Review again.")))
      .toBe('A file changed since the preview. Review again.')
    expect(errorMessage(new Error("Error invoking remote method 'orbit:goals:create': Folder exists"))).toBe('Folder exists')
  })
})

describe('findModel and modelLabel', () => {
  it('look up the catalog and fall back to the id', () => {
    expect(findModel('gpt-6.2-sol')).toMatchObject({ provider: 'codex', label: 'GPT-6.2 Sol' })
    expect(findModel('nope')).toBeUndefined()
    expect(findModel(undefined)).toBeUndefined()
    expect(modelLabel('claude-opus-5-5')).toBe('Opus 5.5')
    expect(modelLabel('custom-model')).toBe('custom-model')
  })
})
