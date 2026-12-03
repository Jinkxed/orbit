// Renders build/icon.svg to build/icon.png (1024x1024, transparent outside the body), which electron-builder turns
// into the app's .icns. Run after editing the SVG: node scripts/build-icon.mjs. Uses the installed Chrome.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const svg = readFileSync(join(root, 'build/icon.svg'), 'utf8')

const browser = await chromium.launch({ channel: 'chrome' })
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 })
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`)
  await page.locator('svg').screenshot({ path: join(root, 'build/icon.png'), omitBackground: true })
} finally {
  await browser.close()
}
console.log('built build/icon.png')
