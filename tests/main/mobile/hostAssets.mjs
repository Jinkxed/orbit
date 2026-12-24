import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PATHS } from '../../../src/renderer/board/hostPaths.ts'

// Keep the phone's template images identical to the board's single-color marks.
for (const host of ['claude', 'codex', 'gemini', 'openrouter']) {
  const dir = join(process.argv[2], `host-${host}.imageset`)
  mkdirSync(dir)
  writeFileSync(join(dir, 'Contents.json'), JSON.stringify({
    images: [{ filename: 'mark.svg', idiom: 'universal' }],
    info: { author: 'xcode', version: 1 },
    properties: { 'preserves-vector-representation': true, 'template-rendering-intent': 'template' },
  }))
  // CoreSVG reads compact arc flags and the following coordinate as one number.
  const path = PATHS[host].replace(/a[^a-z]+/gi, arcs => arcs.replace(/ 0 ([01])([01])(?=[.\d-])/g, ' 0 $1 $2 '))
  writeFileSync(join(dir, 'mark.svg'),
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill-rule="evenodd" d="${path}"/></svg>`)
}
