// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'
import { transformWithEsbuild } from 'vite'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..', '..')
const src = join(root, 'src')
const generatedProtocol = join('main', 'providers', 'codex', 'protocol')

/** Inspect emitted ESM so even an unmarked import used only as a type is elided. */
async function staticSpecifiers(file: string, source: string): Promise<string[]> {
  const { code } = await transformWithEsbuild(source, file, {
    format: 'esm', target: 'esnext', jsx: 'automatic', sourcemap: false, treeShaking: false, tsconfigRaw: {},
  })
  const emitted = ts.createSourceFile(file, code, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS)
  const specifiers: string[] = []
  for (const statement of emitted.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
    const specifier = statement.moduleSpecifier
    if (specifier && ts.isStringLiteral(specifier)) specifiers.push(specifier.text)
  }
  return specifiers
}

/** Each edge back into the current search path closes a cycle. */
function findCycles(graph: ReadonlyMap<string, readonly string[]>): string[] {
  const active = new Set<string>()
  const visited = new Set<string>()
  const path: string[] = []
  const cycles: string[] = []

  function visit(file: string): void {
    if (active.has(file)) {
      cycles.push([...path.slice(path.indexOf(file)), file].map((entry) => relative(root, entry)).join(' -> '))
      return
    }
    if (visited.has(file)) return
    visited.add(file)
    active.add(file)
    path.push(file)
    for (const dependency of graph.get(file) ?? []) visit(dependency)
    path.pop()
    active.delete(file)
  }

  for (const file of graph.keys()) visit(file)
  return cycles
}

describe('static runtime imports', () => {
  it('follows runtime imports and re-exports after type erasure', async () => {
    const specifiers = await staticSpecifiers(join(src, 'example.ts'), `
      import './sideEffect'
      import type { Explicit } from './explicitType'
      import { Implicit } from './implicitType'
      import { type Mixed, value } from './mixedImport'
      export type { ReExported } from './typeReExport'
      export { type Named, other } from './mixedReExport'
      export * from './starReExport'
      export * as group from './namespaceReExport'
      export const read = (item: Explicit | Implicit | Mixed) => ({ item, value })
      export const later = () => import('./dynamic')
    `)
    expect(specifiers.sort()).toEqual([
      './sideEffect', './mixedImport', './mixedReExport', './starReExport', './namespaceReExport',
    ].sort())
  })

  it('does not form a cycle within src', async () => {
    const files = (readdirSync(src, { recursive: true }) as string[])
      .filter((file) => /\.tsx?$/.test(file) && !file.endsWith('.d.ts') && !file.startsWith(generatedProtocol + sep))
      .sort()
      .map((file) => join(src, file))

    // The app and renderer both use bundler resolution. The web config also declares the design system aliases.
    const configPath = join(root, 'tsconfig.web.json')
    const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile)
    if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'))
    const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root, undefined, configPath)
    const resolutionCache = ts.createModuleResolutionCache(root, (file) => file, options)
    const sources = new Set(files)
    const graph = new Map<string, string[]>()

    for (const file of files) {
      const specifiers = await staticSpecifiers(file, readFileSync(file, 'utf8'))
      const dependencies: string[] = []
      for (const specifier of specifiers) {
        const resolved = ts.resolveModuleName(specifier, file, options, ts.sys, resolutionCache).resolvedModule
        if (resolved && sources.has(resolved.resolvedFileName)) dependencies.push(resolved.resolvedFileName)
      }
      graph.set(file, dependencies)
    }

    expect(findCycles(graph)).toEqual([])
  })
})
