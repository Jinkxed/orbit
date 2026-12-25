// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { run } from './run'

const root = resolve(__dirname, '../..')
const ios = join(root, 'native/ios')

function swiftFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.swift'))
    .map(entry => relative(dir, join(entry.parentPath, entry.name)))
    .sort()
}

interface ProjectObject {
  isa: string
  name?: string
  path?: string
  fileSystemSynchronizedGroups?: string[]
  exceptions?: string[]
}

async function readPlist(path: string) {
  const parsed = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', path])
  expect(parsed.status, parsed.stderr).toBe(0)
  return JSON.parse(parsed.stdout)
}

it('stages the iPhone app metadata and production Swift files in their Xcode targets', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'orbit-mobile-stage-'))
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }))
  const app = join(temp, 'iPhone')
  const tailcat = join(temp, 'tailcat')
  const themes = join(temp, 'BuiltIns.swift')
  for (const path of [
    themes,
    join(tailcat, 'swift/Sources/TailcatKit/TestTailcat.swift'),
    join(tailcat, 'swift/include/module.modulemap'),
    join(tailcat, 'swift/build/libtailcat_ios.a'),
    join(tailcat, 'cmd/libtailcat/tailcat.h'),
    join(tailcat, 'LICENSE'),
  ]) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '')
  }
  const stage = await run('/bin/bash', [join(root, 'tests/main/mobile/stage.sh'), app, tailcat, themes])
  expect(stage.status, stage.stderr).toBe(0)

  const config = readFileSync(join(app, 'Config/App.xcconfig'), 'utf8')
  const plist = config.match(/^INFOPLIST_FILE\s*=\s*(\S+)/m)![1]
  expect(await readPlist(join(app, plist))).toMatchObject({ ITSAppUsesNonExemptEncryption: false })

  const project = join(app, 'OrbitMobile.xcodeproj')
  const { objects } = await readPlist(join(project, 'project.pbxproj')) as { objects: Record<string, ProjectObject> }

  const shared = swiftFiles(join(ios, 'Shared')).map(file => join('Shared', file))
  const appFiles = swiftFiles(join(ios, 'App'))
  const widgetFiles = swiftFiles(join(ios, 'Widget'))
  expect(swiftFiles(ios)).toEqual([
    ...appFiles.map(file => join('App', file)),
    ...widgetFiles.map(file => join('Widget', file)),
    ...shared,
  ].sort())

  for (const [name, path, files] of [
    ['OrbitMobile', 'Sources', [...appFiles, ...shared, 'BuiltIns.swift', 'TestTailcat.swift']],
    ['OrbitActivity', 'Widget', [...widgetFiles, ...shared]],
  ] as const) {
    const target = Object.values(objects).find(object => object.isa === 'PBXNativeTarget' && object.name === name)
    const groups = target?.fileSystemSynchronizedGroups?.map(id => objects[id])
    expect(groups?.map(group => ({ isa: group.isa, path: group.path, exceptions: group.exceptions ?? [] })), name).toEqual([
      { isa: 'PBXFileSystemSynchronizedRootGroup', path, exceptions: [] },
    ])
    expect(swiftFiles(join(app, path)), name).toEqual(files.sort())
  }
})
