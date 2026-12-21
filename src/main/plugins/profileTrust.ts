import { createHash, createPublicKey, verify } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

function read(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 ||
        (st.mode & 0o022) || st.size < 1 || st.size > maxBytes) throw new Error()
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** The operator pins the reviewer's key outside guest storage. No cached approval survives
 * removing either file. Invoke at activation, before provider access and before delivery. */
export function verifyProfileTrust(directory: string, profilePayload: string): void {
  try {
    const root = lstatSync(directory)
    if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o022)) throw new Error()
    const pem = read(join(directory, 'reviewer.pem'), 256)
    // createPublicKey also accepts private keys and trailing data. Require one canonical public key.
    if (!pem.toString().startsWith('-----BEGIN PUBLIC KEY-----\n')) throw new Error()
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'ed25519' || !pem.equals(Buffer.from(key.export({ type: 'spki', format: 'pem' })))) {
      throw new Error()
    }
    // The signed payload binds the source, grants, connector and host policy.
    const digest = createHash('sha256').update(profilePayload).digest('hex')
    const signature = read(join(directory, digest + '.sig'), 64)
    if (signature.length !== 64 || !verify(null, Buffer.from(profilePayload), key, signature)) throw new Error()
  } catch {
    throw new Error('denied')
  }
}
