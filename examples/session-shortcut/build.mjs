import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const directory = fileURLToPath(new URL('.', import.meta.url))
const versions = new Map([['1.0.0', 'original'], ['1.1.0', 'revised']])
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
const requested = process.argv.slice(2)
if (requested.length > 1 || (requested.length === 1 && !versions.has(requested[0]))) {
  throw new Error('Pass 1.0.0 or 1.1.0, or omit the version to build both')
}

const stage = mkdtempSync(join(tmpdir(), 'orbit-shortcut-'))
try {
  const compiled = join(stage, 'compiled.js')
  execFileSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), '--strict', '--target', 'ES2022',
    '--module', 'none', '--lib', 'ES2022,DOM', '--types', './orbit-plugin-v0.0.1',
    '--outFile', compiled, 'view.ts'
  ], { cwd: directory, stdio: 'inherit' })
  const source = readFileSync(compiled, 'utf8')

  for (const version of requested.length ? requested : versions.keys()) {
    const output = join(directory, 'dist', version)
    mkdirSync(output, { recursive: true })
    const files = ['manifest.json', 'view.js']
    writeFileSync(join(stage, files[0]), JSON.stringify({ ...manifest, version }, null, 2) + '\n')
    writeFileSync(join(stage, files[1]), '(() => {\nconst layout = ' + JSON.stringify(versions.get(version)) + ';\n' + source + '\n})();\n')
    const timestamp = new Date('2000-01-01T00:00:00Z')
    for (const file of files) {
      const path = join(stage, file)
      chmodSync(path, 0o644)
      utimesSync(path, timestamp, timestamp)
    }
    const archive = join(stage, 'orbit-plugin.zip')
    rmSync(archive, { force: true })
    execFileSync('zip', ['-X', '-0', '-q', archive, ...files], {
      cwd: stage, env: { PATH: process.env.PATH, TZ: 'UTC' }, stdio: 'inherit'
    })
    writeFileSync(join(output, 'orbit-plugin.zip'), readFileSync(archive))
  }
} finally {
  rmSync(stage, { recursive: true, force: true })
}
