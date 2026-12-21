/**
 * electron-builder's custom sign hook (electron-builder.yml `mac.sign`): signs the app as electron-builder would, with
 * its own sign (osx-sign, retried as it retries), but with each file's entitlements from scripts/entitlements.mjs.
 * electron-builder alone gives every nested executable one `entitlementsInherit` file, so a helper that runs no
 * JavaScript engine would get the same JIT permission as one that does. The rest of each file's options (hardened
 * runtime, timestamp) are electron-builder's.
 *
 * The sign is the one electron-builder runs without this hook: app-builder-lib's, resolved through electron-builder so
 * it is that exact copy, never a second osx-sign.
 */
import { createRequire } from 'node:module'
import { ENTITLEMENTS, entitlementsKind } from './entitlements.mjs'

const fromBuilder = createRequire(createRequire(import.meta.url).resolve('electron-builder'))
const { sign: builderSign } = fromBuilder('app-builder-lib/out/codeSign/macCodeSign')

/** electron-builder's per-file options for the app at `app`, with each file's entitlements from the table. */
export function withEntitlements(app, optionsForFile) {
  return (file) => ({ ...optionsForFile(file), entitlements: ENTITLEMENTS[entitlementsKind(app, file)].file })
}

export async function sign(opts) {
  return builderSign({ ...opts, optionsForFile: withEntitlements(opts.app, opts.optionsForFile) })
}
