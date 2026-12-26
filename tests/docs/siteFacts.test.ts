import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TEXT_VARS, TOKEN_KINDS } from '../../src/shared/textTheme'
import { checkThemeFile } from '../../src/shared/themes'
import { CLI_PROVIDERS, PROVIDERS } from '../../src/shared/types'
import { PROVIDER_NAME } from '../../src/shared/providerNames'
import { providerCatalog, setDiscovered } from '../../src/shared/models'
import { bundledProviderFeatures, EXPERIMENTAL, NOT_SUPPORTED, providerFeatures } from '../../src/shared/providerFeatures'
import { HOUSEKEEPING_BACKENDS, MODEL_NAME } from '../../src/shared/housekeeping'
import { PATHS } from '../../src/renderer/board/brands'
import { COLOR_THEMES } from '../../src/renderer/theme/color'
import { HUES, ICONS } from '../../src/renderer/theme/icons/glyphs'
import type { ToolKind } from '../../src/renderer/thread/toolViews'
import { DOT_RETRY_MAX_MS, DOT_RETRY_MS } from '../../src/main/dot/service'
import { minVersion } from 'semver'
import { engines } from '../../package.json'

/**
 * The website repeats lists the app owns: Settings > Supported features (features.html), and the names a theme file may
 * use (themes.html). These keep them in step. When one fails, paste the expected text into the page.
 */
const page = (name: string) => readFileSync(join(__dirname, '../../docs/site', name), 'utf8')

const START = '<!-- supported:start -->'
const END = '<!-- supported:end -->'

const html = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function supportedBlock(): string {
  const head = `<thead><tr><th>Feature</th>${CLI_PROVIDERS.map((p) => `<th>${PROVIDER_NAME[p]}</th>`).join('')}</tr></thead>`
  const rows = bundledProviderFeatures().map((f) => `<tr><th scope="row">${html(f.name)}</th>${CLI_PROVIDERS.map((p) => `<td>${html(f.support[p])}</td>`).join('')}</tr>`)
  const table = ['<div class="table-wrap"><table>', head, '<tbody>', ...rows, '</tbody></table></div>']
  const list = (title: string, items: string[]) => [`<h3>${title}</h3>`, '<ul>', ...items.map((item) => `<li>${html(item)}</li>`), '</ul>']
  return [...table, ...list('Experimental', EXPERIMENTAL), ...list('Not supported', NOT_SUPPORTED)].join('\n')
}

/** Every tool kind an icon theme can name, in the page's order; the type check keeps it complete. */
const TOOL_KINDS = { read: 1, edit: 1, search: 1, list: 1, command: 1, web: 1, agent: 1, plan: 1, other: 1 } satisfies Record<ToolKind, 1>

/** A line of themes.html that ends naming a theme vocabulary: `prefix` then every name, in code, comma separated. */
const oneOf = (prefix: string, names: Iterable<string>) => {
  const line = `${prefix} ${[...names].map((n) => `<code>${n}</code>`).join(', ')}`
  return new RegExp(`${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm')
}

/** A page's block between `open` and `close`, inclusive. */
const block = (text: string, open: string, close: string) => {
  const start = text.indexOf(open)
  const end = text.indexOf(close, start)
  expect(start, `no ${open}`).toBeGreaterThan(-1)
  expect(end, `no ${close} after ${open}`).toBeGreaterThan(start)
  return text.slice(start, end + close.length)
}
// Each page, and the header link marked current on it.
const PAGES = { 'index.html': './', 'features.html': 'features.html', 'themes.html': 'themes.html' }

describe('website', () => {
  it('every Download action goes directly to the latest installer built for Mac', () => {
    const config = readFileSync(join(__dirname, '../../electron-builder.yml'), 'utf8')
    const filename = config.match(/^dmg:\n(?:  .*\n)*?  artifactName: (\S+\.dmg)$/m)?.[1]
    expect(filename).toBe('Orbit.dmg')
    const repo = 'section4-ed/orbit'
    const feed = config.match(/^publish:\n  provider: github\n  owner: (\S+)\n  repo: (\S+)$/m)
    expect(feed?.slice(1).join('/')).toBe(repo)
    const url = `https://github.com/${repo}/releases/latest/download/${filename}`
    for (const name of Object.keys(PAGES)) {
      const links = [...page(name).matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gs)]
      const downloads = links.filter(([, , label]) => label?.includes('Download'))
      expect(downloads.length, name).toBeGreaterThan(0)
      for (const link of downloads) expect(link[1], name).toBe(url)
    }
  })

  // The pages share one header and footer, written into each (the site has no build step).
  it('every page has the same header and footer, with only its own link marked current', () => {
    const headers = Object.entries(PAGES).map(([name, href]) => {
      const header = block(page(name), '<header class="site-header">', '</header>')
      expect(header.match(/aria-current="page"/g), name).toHaveLength(1)
      expect(header, name).toContain(`<a href="${href}" aria-current="page">`)
      return header.replace(' aria-current="page"', '')
    })
    expect(new Set(headers).size).toBe(1)
    const footers = Object.keys(PAGES).map((name) => block(page(name), '<footer class="site-footer">', '</footer>'))
    expect(new Set(footers).size).toBe(1)
  })

  it("features.html's comparison and lists use the bundled facts", () => {
    const features = page('features.html')
    const start = features.indexOf(START)
    const end = features.indexOf(END)
    expect(start, `features.html needs the line ${START}`).toBeGreaterThan(-1)
    expect(end, `features.html needs the line ${END}`).toBeGreaterThan(start)
    expect(features.slice(start + START.length, end).trim()).toBe(supportedBlock())
  })

  it('uses the same comparison as Settings before discovery and keeps the site independent of the live catalog', () => {
    expect(bundledProviderFeatures()).toEqual(providerFeatures(providerCatalog))
    setDiscovered({
      gemini: [
        { id: 'gemini-test-fast', provider: 'gemini', label: 'Fixture Fast', fast: true },
        { id: 'gemini-test-standard', provider: 'gemini', label: 'Fixture Standard' },
      ],
    })
    const fastSupport = (features: ReturnType<typeof providerFeatures>) =>
      features.find((feature) => feature.name.startsWith('Fast mode'))?.support.gemini

    expect(fastSupport(providerFeatures(providerCatalog))).toBe('Fixture Fast')
    expect(fastSupport(bundledProviderFeatures())).toBe('No')
  })

  it("themes.html's example is a theme file Orbit accepts, covering all three levels", () => {
    const themes = page('themes.html')
    const json = themes.slice(themes.indexOf('<pre>[') + '<pre>'.length, themes.indexOf(']</pre>') + 1)
    const defs = checkThemeFile(json)
    expect(defs.map((d) => d.level)).toEqual(['color', 'text', 'icon'])
    // The checker takes any icon or hue name (an unknown one draws the plain file icon), so the example's are checked here.
    for (const value of Object.values(defs[2]!.data as Record<string, string>)) {
      const [icon, hue] = value.split(' ')
      expect(Object.keys(ICONS), value).toContain(icon)
      if (hue) expect([...HUES], value).toContain(hue)
    }
  })

  // Each built-in color theme has a gallery tile (its shot on disk, its name as the caption) or is named in the line
  // under the gallery; the tiles are exactly the themes shoot.sh shoots, so a new theme cannot go unshot.
  it('themes.html shows or names every built-in color theme, and shoot.sh shoots every tile', () => {
    const themes = page('themes.html')
    const tiles = new Map([...themes.matchAll(/src="media\/themes\/([\w-]+)\.avif"[^>]*><\/div><figcaption>([^<]+)</g)].map((m) => [m[1]!, m[2]!]))
    const also = themes.match(/Also built in: (.+)\.<\/p>/)?.[1]?.split(/, | and /) ?? []
    for (const { id, label } of COLOR_THEMES) {
      if (tiles.has(id)) {
        expect(tiles.get(id), id).toBe(label)
        expect(existsSync(join(__dirname, '../../docs/site/media/themes', `${id}.avif`)), id).toBe(true)
      } else expect(also, `${label} has no tile and is not named under the gallery`).toContain(label)
    }
    expect(tiles.size + also.length).toBe(COLOR_THEMES.length)
    const shoot = readFileSync(join(__dirname, '../../docs/site-tools/shoot.sh'), 'utf8')
    const shot = shoot.match(/^themes='([\w -]+)'$/m)?.[1]?.split(' ') ?? []
    expect(shoot).toMatch(/for t in \$themes; do\s+node "\$tools\/capture\.mjs" .*"\$t" board/)
    // Default dark and Light come from the dark and light runs; every other tile has its own.
    expect(['default', 'light', ...shot].sort()).toEqual([...tiles.keys()].sort())
  })

  // Home draws each agent CLI with the app's own mark, lists every one as a platform, and names the housekeeping models
  // as Settings does.
  it("Home's agent marks, platforms and housekeeping models match the app's", () => {
    const home = page('index.html')
    // A mark the app shares between providers (the dot's is OpenAI's) is one symbol the other references.
    const mark = (p: string): string => {
      const symbol = block(home, `<symbol id="m-${p}"`, '</symbol>')
      const shared = symbol.match(/<use href="#m-(\w+)"\/>/)
      return shared ? mark(shared[1]!) : symbol
    }
    for (const p of [...PROVIDERS, 'openrouter'] as const) expect(mark(p), p).toContain(`d="${PATHS[p]}"`)
    const platforms = block(home, '<div class="platforms">', '</div>')
    // Every agent Orbit runs, then OpenRouter (whose models run on Codex), the ChatGPT dot (experimental) last; never
    // Claude Cowork, which Orbit does not support.
    expect([...platforms.matchAll(/href="#m-(\w+)"/g)].map((m) => m[1])).toEqual([...CLI_PROVIDERS, 'openrouter', 'dot'])
    expect(platforms).not.toContain('Cowork')
    const models = block(home, '<ul class="models">', '</ul>')
    expect([...models.matchAll(/href="#m-(\w+)"\/><\/svg>(\w+) on /g)].map((m) => [m[1], m[2]])).toEqual(
      HOUSEKEEPING_BACKENDS.map((b) => [b, MODEL_NAME[b]]),
    )
  })

  // The privacy section's disclosures survive any redesign: every connection Orbit itself makes, and what it changes.
  it("Home's privacy section keeps every disclosure", () => {
    const privacy = block(page('index.html'), '<section id="privacy">', '</section>')
    const connections = ['GitHub releases', 'Plugin releases', 'Plugin connector reads', 'Codex Cloud', 'Orbit for iPhone', 'Claude Remote Control and Codex remote control', 'ChatGPT Sites', 'ChatGPT dot messaging', 'ChatGPT dot briefing', 'ChatGPT dot live updates', 'ChatGPT dot tasks', 'Your site-hosting MCP servers', 'Your git remote', 'Apple', 'OpenAI realtime voice', "Your plans' usage", 'OpenRouter spend', 'Agent installers']
    const egress = block(privacy, '<ul class="egress">', '</ul>')
    const copy = readFileSync(join(__dirname, '../../docs/privacy.md'), 'utf8')
    const text = (s: string) => s.replace(/<[^>]+>/g, '').replaceAll('&amp;', '&').replaceAll('&#39;', "'").trim()
    const entries = [...egress.matchAll(/<strong>(.*?)<\/strong><span>(.*?)<\/span>.*?class="when">.*?<\/span>(.*?)<\/p>/gs)]
    expect(entries).toHaveLength(connections.length)
    for (const entry of entries) expect(copy).toContain(`| ${entry.slice(1).map(text).join(' | ')} |`)
    expect(egress).not.toContain('api.linear.app')
    expect([...egress.matchAll(/<strong>([^<]+)<\/strong>/g)].map((m) => m[1])).toEqual(connections)
    for (const fact of ['<code>ORBIT_USAGE=0</code> turns it off', '--disable-telemetry', 'No telemetry.', "Orbit doesn't sandbox agents.", '# orbit-approval-box', '~/.codex/hooks.json', 'Full Disk Access', "run on Claude whichever agent Housekeeping uses, and stop when it's Off", 'allow-list', 'context isolation', 'content security policy', 'locked-down threads', 'Haiku on Claude', 'spctl --assess', 'Settings › Providers › Phone is on for that agent (it starts off)', 'persistent.oaistatic.com', 'openrouter.ai/api/v1/key', 'never at launch or on a timer', '<code>Orbit OpenRouter</code>']) {
      expect(privacy, fact).toContain(fact)
    }
    // What the dot's socket is sent and what it brings that Orbit has no use for; and every time the dot is looked for.
    const dotFacts = [
      "a connect that sets your account's presence to background, a subscription to ChatGPT's messaging topic, and keep-alive pings",
      'Events for your other ChatGPT conversations reach Orbit too; it drops them unread',
      "at launch, when the Codex sign-in changes, when you turn the dot on, when ChatGPT says the dot's conversation changed, on its own after an error (after 30 seconds, then twice as long each time, up to 10 minutes), and when you click Check again in Settings › Providers or Try again beside the dot",
    ]
    for (const fact of dotFacts) expect(privacy, fact).toContain(fact)
    // The retry waits the page names are the dot's.
    expect([DOT_RETRY_MS, DOT_RETRY_MAX_MS]).toEqual([30_000, 10 * 60_000])
  })

  // Chad, 2026-12-11: Shifts is the first thing after the hero on Home and on Features, and the dot's row is the last of
  // Features' feature rows.
  it('Shifts comes first after the hero on Home and Features, and the dot last on Features', () => {
    const eyebrows = (html: string) => [...html.matchAll(/<article class="feature[^"]*">\s*<div class="feature-text">\s*(?:<div class="feature-head">\s*)?<p class="eyebrow">([^<]+)/g)].map((m) => m[1]!.trim())
    const home = page('index.html')
    expect(home.indexOf('<p class="eyebrow">Shifts</p>')).toBeGreaterThan(home.indexOf('<div class="hero">'))
    expect(home.indexOf('<p class="eyebrow">Shifts</p>')).toBeLessThan(home.indexOf('<p class="eyebrow">Why Orbit</p>'))
    expect(eyebrows(home)[0]).toBe('Shifts')
    const features = eyebrows(page('features.html'))
    expect(features.slice(0, 2)).toEqual(['Shifts', 'Morning brief'])
    expect(features.at(-1)).toBe('ChatGPT dot')
  })

  // Orbit does not support Claude Cowork: the site says so where it lists what Orbit does not do, and promises nothing of it.
  it('says Cowork is not supported, and nowhere else mentions it', () => {
    expect(page('features.html')).toContain('<li>Claude Cowork and chat sessions (Claude Code only supported)</li>')
    for (const file of Object.keys(PAGES)) {
      const mentions = page(file).match(/Cowork/g) ?? []
      expect(mentions.length, file).toBe(file === 'features.html' ? 1 : 0)
    }
  })

  // A still or video on both Home and Features is written the same on each (the site has no build step to share it).
  it('a shot on Home and Features is the same markup on both', () => {
    const shots = (name: string) =>
      new Map([...page(name).matchAll(/<div class="shot">(?:<picture>.*?<\/picture>|<video .*?<\/noscript>)<\/div>/g)].map((m) => [m[0].match(/data-dark="([^"]+)"/)![1]!, m[0]]))
    const home = shots('index.html')
    const features = shots('features.html')
    const shared = [...home.keys()].filter((src) => features.has(src))
    expect(shared.length).toBeGreaterThan(5)
    for (const src of shared) expect(home.get(src), src).toBe(features.get(src))
  })

  // A still or video on both Home and Features is described the same way on each.
  it('a shot on Home and Features has the same description on both', () => {
    const alts = (name: string) =>
      new Map([...page(name).matchAll(/data-dark="(media\/[\w-]+\.(?:avif|mp4))"[^>]*(?:alt|aria-label)="([^"]+)"/g)].map((m) => [m[1]!, m[2]!]))
    const home = alts('index.html')
    const features = alts('features.html')
    const shared = [...home.keys()].filter((src) => features.has(src))
    expect(shared.length).toBeGreaterThan(3)
    for (const src of shared) expect(home.get(src), src).toBe(features.get(src))
  })

  // A click on a still opens its file as taken (zoom.js reads media/full/<name> for media/<name>), so each has one.
  it('every still and theme tile has its full-size file', () => {
    const site = join(__dirname, '../../docs/site')
    const stills = new Set<string>()
    for (const name of Object.keys(PAGES)) {
      // Every img but a poster's (videos do not open) and one already at full size (data-no-zoom).
      for (const m of page(name).matchAll(/<img ([^>]*)>/g)) {
        const attrs = m[1]!
        if (attrs.includes('data-no-zoom')) continue
        for (const s of attrs.matchAll(/(?:src|data-dark|data-light)="(media\/[^"]+\.avif)"/g)) if (!s[1]!.includes('-poster.')) stills.add(s[1]!)
      }
    }
    expect(stills.size).toBeGreaterThan(20)
    for (const still of stills) expect(existsSync(join(site, still.replace(/^media\//, 'media/full/'))), still).toBe(true)
  })

  // The theme is picked before first paint by a script written into each page's <head> (the site has no build step);
  // Home's also preloads its hero, so only the picking lines are compared.
  it('every page picks its theme with the same head script lines', () => {
    const picks = Object.keys(PAGES).map((name) => {
      const lines = block(page(name), '<script>', '</script>').split('\n')
      const pick = lines.filter((line) => line.includes("localStorage.getItem('orbit-site-theme')") || line.includes('dataset.theme =')).join('\n')
      expect(pick.split('\n'), name).toHaveLength(2)
      return pick
    })
    expect(new Set(picks).size).toBe(1)
  })

  it('every image, video, poster, font and script a page names is on disk', () => {
    const site = join(__dirname, '../../docs/site')
    for (const name of Object.keys(PAGES)) {
      const refs = [...page(name).matchAll(/(?:src|srcset|href|data-(?:dark|light)(?:-poster)?)="([^"#:]+\.(?:avif|png|mp4|js|css|woff2))"/g)].map((m) => m[1]!)
      expect(refs.length, name).toBeGreaterThan(3)
      for (const ref of refs) expect(existsSync(join(site, ref)), `${name}: ${ref}`).toBe(true)
    }
    // What Home's head script preloads, for each theme, is a file that exists.
    const preload = page('index.html').match(/hero\.href = '([^']+)' \+ t \+ '([^']+)'/)
    expect(preload, "Home's head script preloads the hero's poster").not.toBeNull()
    for (const t of ['dark', 'light']) expect(existsSync(join(site, `${preload![1]}${t}${preload![2]}`)), `preloaded for ${t}`).toBe(true)
    // The stylesheet's own files (the font, through the fonts link into the design system).
    const css = readFileSync(join(site, 'site.css'), 'utf8')
    const urls = [...css.matchAll(/url\('([^')]+)'\)/g)].map((m) => m[1]!)
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) expect(existsSync(join(site, url)), `site.css: ${url}`).toBe(true)
  })

  it("the README and features.html name the Node version package.json's engines supports", () => {
    const minimum = minVersion(engines.node)!
    const required = `Node ${minimum.major} (${minimum.version} or later)`
    expect(readFileSync(join(__dirname, '../../README.md'), 'utf8')).toContain(`You need ${required},`)
    expect(page('features.html')).toContain(`<p>You need ${required},`)
  })

  it('published URLs in the deployment guide and README name pages and anchors that exist', () => {
    const readme = ['docs/site-tools/README.md', 'README.md'].map(file => readFileSync(join(__dirname, '../..', file), 'utf8')).join('\n')
    const links = [...readme.matchAll(/https:\/\/section4-ed\.github\.io\/orbit\/([^)"\s]*)/g)].map((m) => m[1]!)
    expect(links.length).toBeGreaterThan(3)
    for (const link of links) {
      const [file = '', anchor] = link.split('#')
      const html = page(file || 'index.html')
      if (anchor) expect(html, link).toContain(`id="${anchor}"`)
    }
  })

  it('keeps the repository comparison in sync with every bundled provider and feature', () => {
    const guide = readFileSync(join(__dirname, '../../docs/provider-support.md'), 'utf8')
    const cells = (line: string) => line.slice(1, -1).split('|').map(cell => cell.trim())
    const rows = guide.split('\n').filter(line => line.startsWith('|')).map(cells)
    expect(guide.split('\n').filter(line => line.startsWith('- '))).toEqual(
      [...EXPERIMENTAL, ...NOT_SUPPORTED].map(item => `- ${item}`),
    )
    expect(rows[0]).toEqual(['Feature', ...CLI_PROVIDERS.map(p => PROVIDER_NAME[p])])
    expect(rows.slice(2)).toEqual(bundledProviderFeatures().map(f => [f.name, ...CLI_PROVIDERS.map(p => f.support[p])]))
  })

  it('keeps setup, storage, usage and privacy guidance available outside the website', () => {
    const read = (file: string) => readFileSync(join(__dirname, '../..', file), 'utf8')
    for (const file of ['README.md', 'docs/using-orbit.md', 'docs/site/index.html', 'docs/site/features.html']) {
      const copy = read(file)
      expect(copy).toContain('GitHub Copilot CLI')
      expect(copy).not.toMatch(/Three providers, one starting point|any of the three|each session would cost at API list prices/i)
    }
    const features = page('features.html')
    for (const text of [features, read('docs/copilot.md')]) {
      for (const fact of ['copilot --resume=', '~/.copilot/session-state/', 'COPILOT_HOME']) expect(text).toContain(fact)
    }
    expect(features).toContain('AI credits or premium requests')
    expect(features).toContain('Linked work')
    expect(features).toContain('directly in the folder')
    expect(read('README.md')).toContain('docs/privacy.md')
    expect(read('docs/using-orbit.md')).toContain('provider-support.md')
    expect(read('native/ios/App/MobileViews.swift')).toContain('github.com/section4-ed/orbit/blob/main/docs/privacy.md#privacy-on-iphone')
    expect(read('docs/privacy.md')).toContain('## Privacy on iPhone')
  })

  it("themes.html names every text variable, tool kind, icon and hue, and nothing else", () => {
    const themes = page('themes.html')
    const plain = TEXT_VARS.filter((v) => !v.startsWith('syn-'))
    expect(themes).toMatch(oneOf('<code>--text-</code> followed by one of:', plain))
    expect(themes).toMatch(oneOf('<code>--text-syn-</code> followed by one of:', TOKEN_KINDS))
    expect(themes).toMatch(oneOf('<code>tool:</code> followed by one of:', Object.keys(TOOL_KINDS)))
    expect(themes).toMatch(oneOf('Icons, one of:', Object.keys(ICONS)))
    expect(themes).toMatch(oneOf('Hues, one of:', HUES))
  })
})
