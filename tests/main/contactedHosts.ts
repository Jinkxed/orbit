/**
 * Every host the main process, the code it shares with the window (src/shared) and the native code name, pinned:
 * contactedHosts.test.ts scans them (hostScan.ts) and fails when a host appears that is not here, or one here is no
 * longer named. Adding a host means adding it here, saying what it is for, and whether it carries what the person using
 * Orbit wrote or their sessions' content (`content`). Each one that does must be named in the site's list of what
 * leaves the Mac (docs/site/index.html), by the text in `site`.
 *
 * Not here, because no host is in Orbit's code: model traffic and remote control go through each agent's own CLI; the
 * iPhone connection uses Tailcat's relay directory and relays, which the Go library names. The site names both.
 */
export interface ContactedHost {
  host: string
  /** What it is for, in a few words. */
  for: string
  /** Whether what goes to it includes the person's own content (messages, session content). */
  content: boolean
  /** The text the site's privacy list names it by; required when `content`. */
  site?: string
}

export const CONTACTED_HOSTS: ContactedHost[] = [
  { host: 'agentclientprotocol.com', for: 'Copilot Agent mode identifier, never requested', content: false },
  { host: new URL('https://section4-ed.github.io/orbit/#iphone-privacy').hostname, for: 'Privacy policy opened from the iPhone app', content: false },
  { host: 'api.github.com', for: 'Plugin repository and release checks and archive requests', content: false, site: 'api.github.com' },
  { host: 'release-assets.githubusercontent.com', for: 'GitHub plugin release downloads', content: false, site: 'release-assets.githubusercontent.com' },
  { host: 'objects.githubusercontent.com', for: 'GitHub plugin release downloads', content: false, site: 'objects.githubusercontent.com' },
  { host: 'github.com', for: 'Update checks and downloads (the update feed, electron-builder.yml)', content: false, site: 'github.com/section4-ed/orbit' },
  {
    host: 'chatgpt.com',
    for: "The ChatGPT dot's API: finds the dot, reads and sends its messages and Orbit's updates; ChatGPT pages opened in the browser",
    content: true,
    site: 'chatgpt.com/backend-api',
  },
  { host: 'ws.chatgpt.com', for: "The ChatGPT dot's live socket: change and typing signals", content: false, site: 'ws.chatgpt.com' },
  { host: 'codex-cloud-backend.chatgpt.com', for: "The ChatGPT dot's task status, read by task id", content: false, site: 'codex-cloud-backend.chatgpt.com' },
  { host: 'api.openai.com', for: 'Never contacted: the claim name read in the Codex sign-in token', content: false },
  {
    host: 'openrouter.ai',
    for: "Sessions on OpenRouter's models (the API base their CLI is given), the key's spend, and its key and routing pages",
    content: true,
    site: 'OpenRouter, for sessions on its models',
  },
  { host: 'claude.ai', for: "Claude Code's installer; routine and artifact pages opened in the browser", content: false, site: 'claude.ai/install.sh' },
  { host: 'antigravity.google', for: "Antigravity's agy installer", content: false, site: 'antigravity.google/cli/install.sh' },
  { host: 'persistent.oaistatic.com', for: "The ChatGPT app's download, for Codex", content: false, site: 'persistent.oaistatic.com' },
  { host: 'linear.app', for: 'Never contacted: Linear issue links, recognized and opened in the browser', content: false },
  // Links in connector results that a ticket lookup counts as evidence (src/shared/urls.ts): matched, never fetched.
  { host: 'slack.com', for: 'Never contacted: Slack links recognized as evidence', content: false },
  { host: 'docs.google.com', for: 'Never contacted: Google Docs links recognized as evidence', content: false },
  { host: 'drive.google.com', for: 'Never contacted: Google Drive links recognized as evidence', content: false },
  { host: 'mail.google.com', for: 'Never contacted: Gmail links recognized as evidence', content: false },
  { host: 'calendar.google.com', for: 'Never contacted: Google Calendar links recognized as evidence', content: false },
  { host: 'granola.ai', for: 'Never contacted: Granola links recognized as evidence', content: false },
]
