import { promisify } from 'node:util'
import { fromBuffer, type Entry, type ZipFile } from 'yauzl'
import { ORBIT_PLUGIN_API_VERSION, parseManifest, parsePluginTag } from '../../shared/plugins/manifest'
import { MAX_ARCHIVE_BYTES } from './github'

export const MAX_ARCHIVE_ENTRIES = 64
export const MAX_EXPANDED_BYTES = 8 * 1024 * 1024
export const MAX_ENTRY_PATH = 160
export const MAX_VIEW_BYTES = 2 * 1024 * 1024
const MAX_MANIFEST_BYTES = 16 * 1024
const PATH_SEGMENT = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/
const UTF8 = new TextDecoder('utf-8', { fatal: true })

function checkedEntry(entry: Entry): { path: string; directory: boolean } {
  const directory = entry.fileName.endsWith('/')
  const type = (entry.externalFileAttributes >>> 16) & 0o170000
  if (type !== 0 && type !== (directory ? 0o040000 : 0o100000)) throw new Error('Plugin archives may contain only regular files and directories')
  if ((entry.externalFileAttributes & 0x10) && !directory) throw new Error('Invalid archive directory entry')
  const path = directory ? entry.fileName.slice(0, -1) : entry.fileName
  if (!path || path.length > MAX_ENTRY_PATH || !path.split('/').every((part) => PATH_SEGMENT.test(part) && part.trim() === part && !part.endsWith('.'))) {
    throw new Error('Unsafe plugin archive path')
  }
  if (directory && entry.uncompressedSize !== 0) throw new Error('Invalid archive directory size')
  return { path, directory }
}

/** Reads ZIP entries into bounded memory. Only the verified archive itself is written to disk. */
export async function readPluginArchive(bytes: Buffer, expectedTag: string) {
  if (bytes.length < 1 || bytes.length > MAX_ARCHIVE_BYTES) throw new Error('Plugin archive exceeds its compressed size limit')
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true },
      (error, opened) => error ? reject(error) : resolve(opened),
    )
  })
  const files = new Map<string, Buffer>()
  const paths = new Map<string, boolean>()
  let expanded = 0
  try {
    if (zip.entryCount > MAX_ARCHIVE_ENTRIES) throw new Error('Plugin archive has too many entries')
    await new Promise<void>((resolve, reject) => {
      zip.once('error', reject)
      zip.once('end', resolve)
      zip.on('entry', (entry: Entry) => {
        void (async () => {
          const { path, directory } = checkedEntry(entry)
          const key = path.toLowerCase()
          if (paths.has(key) || [...paths].some(([other, otherDir]) =>
            (!directory && other.startsWith(`${key}/`)) || (!otherDir && key.startsWith(`${other}/`)),
          )) throw new Error('Duplicate or conflicting plugin archive path')
          paths.set(key, directory)
          expanded += entry.uncompressedSize
          if (expanded > MAX_EXPANDED_BYTES) throw new Error('Plugin archive exceeds its expanded size limit')
          if (!directory) {
            const stream = await promisify(zip.openReadStream.bind(zip))(entry)
            const chunks: Buffer[] = []
            let size = 0
            for await (const chunk of stream) {
              size += chunk.length
              if (size > entry.uncompressedSize) throw new Error('Plugin archive entry exceeds its declared size')
              chunks.push(chunk)
            }
            files.set(path, Buffer.concat(chunks, size))
          }
          zip.readEntry()
        })().catch(reject)
      })
      zip.readEntry()
    })
  } finally {
    zip.close()
  }
  const manifestBytes = files.get('manifest.json')
  if (!manifestBytes?.length || manifestBytes.length > MAX_MANIFEST_BYTES) throw new Error('Plugin archive needs a bounded root manifest.json')
  const manifest = parseManifest(JSON.parse(UTF8.decode(manifestBytes)), ORBIT_PLUGIN_API_VERSION)
  const tag = parsePluginTag(expectedTag)
  if (!tag || tag.version !== manifest.version || (tag.id !== undefined && tag.id !== manifest.id)) {
    throw new Error('The plugin manifest ID and version must match the GitHub tag')
  }
  const code = files.get(manifest.view)
  if (!code?.length || code.length > MAX_VIEW_BYTES) throw new Error('Plugin archive is missing its bounded view entry')
  UTF8.decode(code)
  return { manifest, code }
}
