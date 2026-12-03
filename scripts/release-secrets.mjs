// One-time (and on renewal) signing setup for releases:
//   node scripts/release-secrets.mjs --cer <developerID_application.cer> --p8 <AuthKey_XXXX.p8> --key-id <id> --issuer <uuid> [--repo owner/name]
// Pairs Apple's Developer ID certificate with the private key in ~/.orbit-signing (made with the CSR uploaded to
// Apple), packs both into a password-protected .p12, and stores what the Release workflow needs as secrets on the
// repo that runs it: origin's GitHub repo, or --repo. Nothing goes into a keychain (local builds are ad hoc, and a
// Developer ID any process could sign with is not one to keep around). Once every secret is set, the private key is
// deleted: the certificate then lives only in the repo's secrets, and renewal starts from a new key and CSR. Nothing
// secret is printed, failures included.
// Forks: README's "Signed builds from a fork" has the steps.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { originRepo, reason } from './githubRepo.mjs'

const dir = join(homedir(), '.orbit-signing')
const key = join(dir, 'developer-id.key')
const { values } = parseArgs({
  options: { cer: { type: 'string' }, p8: { type: 'string' }, 'key-id': { type: 'string' }, issuer: { type: 'string' }, repo: { type: 'string' } },
})
for (const name of ['cer', 'p8', 'key-id', 'issuer']) {
  if (!values[name]) {
    console.error(`missing --${name}`)
    process.exit(1)
  }
}
let repo = values.repo
if (repo === undefined) {
  try {
    repo = originRepo(join(dirname(fileURLToPath(import.meta.url)), '..'))
  } catch (err) {
    console.error(`release-secrets: ${reason(err)}; name the repo with --repo owner/name`)
    process.exit(1)
  }
} else if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error(`--repo must look like owner/name, got ${repo}`)
  process.exit(1)
}
for (const file of [values.cer, values.p8, key]) {
  if (!existsSync(file)) {
    console.error(`not found: ${file}`)
    process.exit(1)
  }
}

/**
 * Runs one step; a failure prints only the step and how its command ended, never the error itself, which can carry
 * what was piped in or printed. The command's own stderr still shows (inherited); none of them prints a secret there.
 */
function step(label, fn) {
  try {
    return fn()
  } catch (err) {
    const how = err && typeof err === 'object' && 'status' in err && err.status !== null ? `exit ${err.status}` : (err?.code ?? 'failed')
    console.error(`release-secrets: ${label} failed (${how})`)
    process.exit(1)
  }
}

const run = (cmd, args, { input, env } = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', input, env: env ? { ...process.env, ...env } : process.env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'inherit'] })
const secret = (name, value) => step(`setting ${name}`, () => run('gh', ['secret', 'set', name, '-R', repo], { input: value }))

// The certificate in PEM form and the .p12 are only steps toward the secrets: they live in a temp folder, removed
// however this ends.
const tmp = mkdtempSync(join(tmpdir(), 'orbit-signing-'))
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }))
const pem = join(tmp, 'developer-id.pem')
const p12 = join(tmp, 'developer-id.p12')
// The .p12's password goes only to openssl (in its environment, not its arguments) and the CSC_KEY_PASSWORD secret.
const password = randomBytes(24).toString('base64url')
step('reading the certificate', () => run('openssl', ['x509', '-inform', 'DER', '-in', values.cer, '-out', pem]))
const subject = step('reading the certificate subject', () => run('openssl', ['x509', '-in', pem, '-noout', '-subject']))
if (!subject.includes('Developer ID Application')) {
  console.error(`That certificate is not a Developer ID Application certificate: ${subject.trim()}`)
  process.exit(1)
}
step('packing the .p12', () =>
  run('openssl', ['pkcs12', '-export', '-inkey', key, '-in', pem, '-out', p12, '-passout', 'env:ORBIT_P12_PASSWORD'], { env: { ORBIT_P12_PASSWORD: password } }),
)

secret('CSC_LINK', readFileSync(p12).toString('base64'))
secret('CSC_KEY_PASSWORD', password)
secret('APPLE_API_KEY_P8', readFileSync(values.p8, 'utf8'))
secret('APPLE_API_KEY_ID', values['key-id'])
secret('APPLE_API_ISSUER', values.issuer)

// Every secret is set: the private key (and a .p12 an older version of this script left) goes.
for (const file of [key, join(dir, 'developer-id.p12')]) rmSync(file, { force: true })

console.log(subject.trim())
console.log(step('listing the secrets', () => run('gh', ['secret', 'list', '-R', repo])).trim())
console.log(`Deleted ${key}: the certificate now lives only in ${repo}'s secrets. Renewal makes a new key and CSR.`)
