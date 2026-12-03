// Compiles the on-device transcription helper (native/speech/orbit-speech.swift) to resources/bin/orbit-speech.
// Skipped when the binary is newer than the source. `pnpm dev` and `pnpm build` run it first.
import { spawnSync } from 'node:child_process'
import { mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, 'native/speech/orbit-speech.swift')
const binary = join(root, 'resources/bin/orbit-speech')

const mtime = (path) => {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

const built = mtime(binary)
if (built !== null && built > mtime(source)) {
  console.log('orbit-speech is up to date')
  process.exit(0)
}

if (spawnSync('swiftc', ['--version'], { stdio: 'ignore' }).error) {
  console.error('build-speech: swiftc was not found. Install the Xcode Command Line Tools (xcode-select --install).')
  process.exit(1)
}

mkdirSync(dirname(binary), { recursive: true })
const result = spawnSync('swiftc', ['-parse-as-library', '-O', source, '-o', binary], { stdio: 'inherit' })
if (result.status !== 0) {
  console.error(`build-speech: swiftc failed (exit ${result.status ?? result.signal})`)
  process.exit(1)
}
console.log(`built ${binary}`)
