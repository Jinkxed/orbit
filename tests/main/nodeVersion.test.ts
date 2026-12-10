// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { devDependencies, engines } from '../../package.json'

// package.json's engines.node is the one Node version Orbit supports: the release workflows install it from there
// (setup-node's node-version-file). It and the Node typings must be the Node inside Orbit's Electron, which this suite
// runs on. The README and the site say it too (tests/docs/siteFacts.test.ts).
describe('the supported Node version', () => {
  it("is the major of the Node inside Orbit's Electron, for engines and the Node typings", () => {
    expect(process.versions.electron, 'run the suite with `node --run test`, on Electron').toBeDefined()
    const major = process.versions.node.split('.')[0]
    expect(engines.node).toBe(`${major}.x`)
    expect(devDependencies['@types/node'].match(/\d+/)?.[0], "@types/node's major").toBe(major)
  })
})
