import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const RAW = '?raw'

export async function resolve(specifier, context, next) {
  // Vite's `?raw` import (a file's text as the default export): resolved as the file, loaded below.
  if (specifier.endsWith(RAW)) {
    const resolved = await next(specifier.slice(0, -RAW.length), context)
    return { ...resolved, url: resolved.url + RAW, format: 'module', shortCircuit: true }
  }
  try {
    return await next(specifier, context)
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw err
    for (const suffix of ['.ts', '/index.ts']) {
      try {
        return await next(specifier + suffix, context)
      } catch {
        // try the next form
      }
    }
    throw err
  }
}

export async function load(url, context, next) {
  if (!url.endsWith(RAW)) return next(url, context)
  const text = readFileSync(fileURLToPath(url.slice(0, -RAW.length)), 'utf8')
  return { format: 'module', source: `export default ${JSON.stringify(text)}`, shortCircuit: true }
}
