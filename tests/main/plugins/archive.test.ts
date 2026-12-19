// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { MAX_ARCHIVE_ENTRIES, MAX_ENTRY_PATH, MAX_EXPANDED_BYTES, readPluginArchive } from '../../../src/main/plugins/archive'
import { MAX_ARCHIVE_BYTES } from '../../../src/main/plugins/github'
import { sampleFiles, zipFiles } from './releaseFixture'

describe('plugin ZIP validation', () => {
  it('reads the standalone manifest and the selected view', async () => {
    const files = sampleFiles('1.1.0', { view: 'views/start.js' })
    const result = await readPluginArchive(zipFiles({ 'manifest.json': files['manifest.json'], 'views/start.js': files['view.js'] }), 'v1.1.0')
    expect(result.manifest.version).toBe('1.1.0')
    expect(result.code.toString()).toContain('Session shortcut 1.1.0')
  })

  it('binds a scoped tag to both the manifest ID and the complete stable version', async () => {
    const archive = zipFiles(sampleFiles('1.0.0', { id: 'tools-v2' }))
    for (const tag of ['tools-v2-v1.0.0', 'v1.0.0', '1.0.0']) {
      await expect(readPluginArchive(archive, tag)).resolves.toMatchObject({ manifest: { id: 'tools-v2' } })
    }
    for (const tag of ['other-v1.0.0', 'tools-v2-v1.0.1', 'tools-v2-1.0.0', 'tools-v2-v1.0.0-beta']) {
      await expect(readPluginArchive(archive, tag)).rejects.toThrow('GitHub tag')
    }
  })

  it('rejects mismatched tags, incompatible API, missing views and duplicate normalized names', async () => {
    await expect(readPluginArchive(zipFiles(sampleFiles()), 'v2.0.0')).rejects.toThrow('match the GitHub tag')
    await expect(readPluginArchive(zipFiles(sampleFiles('1.0.0', { orbitApi: '^2.0.0' })), 'v1.0.0')).rejects.toThrow('Unsupported')
    await expect(readPluginArchive(zipFiles(sampleFiles('1.0.0', { view: 'missing.js' })), 'v1.0.0')).rejects.toThrow('view entry')
    await expect(readPluginArchive(zipFiles({ ...sampleFiles(), 'VIEW.js': 'duplicate' }), 'v1.0.0')).rejects.toThrow('Duplicate')
  })

  it('rejects symbolic links and invalid archive paths', async () => {
    const files = sampleFiles()
    await expect(readPluginArchive(zipFiles(files, false, { 'extra.js': 'view.js' }), 'v1.0.0')).rejects.toThrow('only regular files')
    await expect(readPluginArchive(zipFiles({ ...files, 'bad name.js': 'x' }), 'v1.0.0')).rejects.toThrow('Unsafe')
  })

  it('enforces compressed, expanded, entry count and path limits', async () => {
    const files = sampleFiles()
    const size = Buffer.byteLength(files['manifest.json']) + Buffer.byteLength(files['view.js'])
    await expect(readPluginArchive(Buffer.alloc(MAX_ARCHIVE_BYTES + 1), 'v1.0.0')).rejects.toThrow('compressed size')
    await expect(readPluginArchive(zipFiles({ ...files, 'extra.txt': Buffer.alloc(MAX_EXPANDED_BYTES - size) }, true), 'v1.0.0')).resolves.toBeTruthy()
    await expect(readPluginArchive(zipFiles({ ...files, 'extra.txt': Buffer.alloc(MAX_EXPANDED_BYTES - size + 1) }, true), 'v1.0.0')).rejects.toThrow('expanded size')
    const entries = Object.fromEntries(Array.from({ length: MAX_ARCHIVE_ENTRIES - 2 }, (_, index) => [`entry-${index}`, '']))
    await expect(readPluginArchive(zipFiles({ ...files, ...entries, ['a'.repeat(MAX_ENTRY_PATH)]: 'x' }), 'v1.0.0')).rejects.toThrow('too many entries')
    await expect(readPluginArchive(zipFiles({ ...files, ...entries }), 'v1.0.0')).resolves.toBeTruthy()
    await expect(readPluginArchive(zipFiles({ ...files, ['a'.repeat(MAX_ENTRY_PATH)]: 'x' }), 'v1.0.0')).resolves.toBeTruthy()
    await expect(readPluginArchive(zipFiles({ ...files, ['a'.repeat(MAX_ENTRY_PATH + 1)]: 'x' }), 'v1.0.0')).rejects.toThrow('Unsafe')
  })
})
