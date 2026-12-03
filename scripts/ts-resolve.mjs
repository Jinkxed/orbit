// Lets `node scripts/*.ts` import src modules written with extensionless relative specifiers.
import { register } from 'node:module'
register('./ts-resolve-hooks.mjs', import.meta.url)
