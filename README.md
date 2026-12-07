<p align="center">
  <img src="build/icon.png" width="112" alt="Orbit app icon">
</p>

<h1 align="center">Orbit</h1>

<p align="center">
  One Mac app for your Claude Code, Codex and Gemini sessions.<br>
  It drives the command-line tools you already use and pay for, and keeps every session where those tools keep it.
</p>

<p align="center">
  <a href="https://github.com/Jinkxed/orbit/releases/latest"><strong>Download for Mac</strong></a> ·
  <a href="#features">Features</a> ·
  <a href="#privacy-and-security">Privacy and security</a> ·
  <a href="#where-your-data-lives">Your data</a> ·
  <a href="#themes">Themes</a> ·
  <a href="#build-from-source">Build from source</a>
</p>

<p align="center">
  <a href="https://github.com/Jinkxed/orbit/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Jinkxed/orbit?label=release"></a>
  <img alt="macOS 26 or later on Apple silicon" src="https://img.shields.io/badge/macOS-26%2B%2C%20Apple%20silicon-black">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/media/hero-light.png">
  <img alt="Orbit's board: sessions from Claude, Codex and Gemini in four columns, Previous work, Recent and Idle, Working, and Needs you, with three sessions from different projects grouped as Pricing launch" src="docs/media/hero-dark.png">
</picture>

<sub>Screenshots and recordings use Orbit's built-in sample data.</sub>

> [!IMPORTANT]
> **Claude Code sessions you start in Orbit reach the Claude desktop app only when you send them there.**
> Orbit runs the `claude` command-line tool, which saves each session's transcript in `~/.claude/projects`. The Claude
> desktop app lists only the sessions it keeps its own record for, so its sidebar leaves them out, as it does sessions
> you start by typing `claude` in Terminal. Its **Help > Troubleshooting > Import Claude Code CLI Sessions…** skips them
> too, because Orbit runs Claude Code in print mode (`claude -p`).
>
> To continue one in the Claude app, click **Open in Claude** on its card. Orbit hands it over the way Claude Code's own
> `/desktop` command does: the Claude app adds it to its sidebar with its whole history and opens it. A turn running in
> Orbit has to end first, so one app writes the session at a time. In a terminal, `claude --resume <session id>` in the
> session's folder works too.
>
> Codex is different: sessions you start in Orbit appear in the ChatGPT app's Codex sidebar right away, beside the ones
> you started there.

## Why Orbit

When you come back to a piece of work a week later, you usually remember what you were trying to get done. You rarely
remember which app you asked, what the opening question was, or what the session was called. With three agents
running across a dozen projects, the question that matters most is simply "what is waiting on me?"

Orbit puts every session on one board, sorted by what it needs from you, and lets you answer, continue or start work
in any of the three agents from the same window. A few choices set it apart:

- **It runs the tools you already have.** Orbit drives the official `claude`, `codex` and `agy` command-line tools,
  signed in to your own accounts and plans. No API keys, no new account, no middleman service, and no Orbit server.
- **Nothing is locked in.** Each session is saved by the tool that ran it, in that tool's own folder. Quit Orbit and
  every session is still there for `claude --resume`, the ChatGPT app or `agy --resume`.
- **It sees work you started elsewhere.** Sessions from the Claude desktop app, the ChatGPT app's Codex and your
  terminal show up on the board too, and you can answer their approvals from Orbit.
- **It works across projects and agents.** Drag sessions from different repos and different agents into one group,
  use any agent's skills in any other agent, and fork a session into a different agent with its context.
- **It stays local.** No telemetry, no analytics, no crash reporting, and no connectors of its own. The full list of
  what Orbit sends over the network is [below](#what-leaves-your-mac).
- **It's open source** under the MIT license, and every release is built in public from this repository (see
  [Verify your download](#verify-your-download)).

## Features

### One board for every session

Sessions sit in four columns by what they need: **Needs you** (an approval or a question is waiting), **Working**,
**Recent · Idle** (finished in the last day) and **Previous work** (older, kept for 30 days unless you pin it). A card
shows the session's title, folder, the latest update, how long it has been working, its git branch and state (read from
your local repo, never fetched), and any Linear tickets the session touched. Click a card to read the thread, or the
arrow to open it in the app it came from. Click a provider's mark above the board to show only its sessions, and press
**⌘K** to search titles, first messages, folders, decisions and file names.

### Group sessions across projects by dragging them

https://github.com/user-attachments/assets/87118b94-a4c8-431e-a230-e11fa60d5685

<sub>Dragging a Codex session from the pricing-model project onto one from pricing-pages makes a group, named Pricing
launch here, and a session from the docs-site project joins it.</sub>

Work rarely lives in one repo. A launch touches the pricing service, the docs site and the marketing page, each its own
folder and maybe its own agent. Drag one session card onto another and the two become a group; Orbit names it after
the folder they share, or "New group" when they come from different places, and opens the name for you to type over.

- **Add** a session by dropping it on the group.
- **Take one out** by dragging it to empty space in a column, or with its remove button.
- **Ungroup** from the group card to break it up.
- **Pin** a group to keep it as a tab of its own.

A group can mix projects, folders and agents (Claude, Codex and Gemini in one group), and holds up to 100 sessions. It
sits in the column of its most pressing session, so a group with one session waiting on you sits in Needs you, says
which one, and folds the rest underneath. Groups are kept in Orbit's own database, so they survive restarts and
continuing a session in Orbit.

### Answer approvals without switching apps

<p align="center">
  <img src="docs/media/thread.png" width="900" alt="A Claude session open in Orbit, asking to run git push, with Allow and Deny buttons and the command to resume it in a terminal">
</p>

When an agent asks to run a command or edit a file, the card moves to Needs you and the request appears in the thread
with the exact command, its folder and the agent's reason. Allow, deny or allow it for the rest of the session, and
answer multiple-choice questions in place. This works for sessions Orbit started and, through a small hook Orbit adds
to Claude Code and Codex, for sessions you started in their own apps or a terminal (see
[What Orbit changes on your Mac](#what-orbit-changes-on-your-mac)). Every thread also shows the command that resumes it
in a terminal.

### One composer for three agents

The box at the bottom starts a session in any agent: pick the model and effort, the folder (or a fresh scratch
folder), and **Auto** or **Full access** permissions, then attach images, PDFs or any file. In a session, `/` lists the
slash commands and skills, and `!` runs a shell command. Skills you have installed for any of the three agents work in
all of them: a skill from `~/.claude/skills` runs in a Codex session, and one from `~/.codex/skills` in Claude.

A session can start **side sessions**, fresh or forked, which fold under its card instead of crowding the board, and
agents in Orbit can start their own side sessions to work in parallel.

### Tasks

<p align="center">
  <img src="docs/media/tasks.png" width="900" alt="The Tasks page with three task groups, Retry and release, iOS checks and Docs cleanup, each with Screen and Send">
</p>

A follow-up list Orbit keeps from what your sessions finish with, so deferred work doesn't get lost. Every task is
labeled **Auto** (written by Orbit's Tasks session) or **Manual** (written by you). **Group similar** sorts the open ones
into groups, and **Screen and send** checks each Auto task before anything goes out (Ready, Needs detail, Only you, Not
needed), then starts one session per task you tick and gathers them as one group on the board.

### Agents

<p align="center">
  <img src="docs/media/agents.png" width="900" alt="The Agents tab listing scheduled tasks, cloud tasks and side sessions running now">
</p>

One read-only list of the work that runs without you: Claude scheduled tasks and routines, Codex automations and Codex
Cloud tasks, and the side sessions running right now. Each row opens in the app that owns it.

### Sites

One list of your published pages: Claude artifacts (read from your Claude Code sessions' own records) and ChatGPT
Sites, yours and those shared with you to edit (listed through Codex's Sites connector, on Codex's own sign-in). Each
row opens the page in your browser or copies its link, and goes to the session that published it when Orbit lists that
session. Managing a site stays in Claude or ChatGPT; each section links there.

Any MCP server you installed in Claude Code (a claude.ai connector too) or Codex that hosts sites gets a section of its
own, called through the agent that has it, on that agent's sign-in, with change title and change address when the server
offers them. Orbit has no code for any particular service: a server shows up when its tools meet
[the site contract](docs/site-mcps.md).

### Cost and usage

<p align="center">
  <img src="docs/media/cost.png" width="530" alt="Hovering a card's OpenAI mark shows: Hosted by OpenAI, $4.12 at API prices so far">
</p>

Hover a card's provider mark to see what the session's work would cost at API list prices, counting its side
sessions. You're billed by your plan, not by this figure; it shows what the work would be worth on the API. Prices
come from a table built into Orbit, and a model without a published price is named rather than guessed. The corner of
the window shows how much of each plan's usage limit you've used, and a chip in the composer compares the hours your
agents worked this week with yours.

### And the rest

- **Dictation and voice.** Talk instead of typing. Speech is transcribed on your Mac, and replies can be read aloud.
  Codex sessions can hold a live voice conversation.
- **Keeps running when you quit.** Quitting Orbit, a crash or an update leaves Claude and Codex turns running. Orbit
  picks them back up on the next launch, and while it's closed, a turn that needs your approval posts a macOS
  notification.
- **Tidies up after itself.** Marking a session done removes its git worktree and branch (and the remote branch, once
  it's merged), and asks first if anything there is uncommitted, unpushed or still running.
- **Themes** for the app, the text in threads and the file icons, including your own. See [Themes](#themes).

## What it supports

Settings > Supported features in the app shows this same table.

<!-- supported:start -->
| Feature | Claude | ChatGPT | Gemini |
| --- | --- | --- | --- |
| Start and resume sessions | Yes | Yes | Yes |
| Choose the model | Yes | Yes | What the account offers (Hydrogen on the starter quota) |
| Effort | Low to Max | Low to Ultra | Low to Extra high |
| Fast mode (in the model menu) | Opus 5.5, Fable 5.2 (Claude Code 2.1.321+) | Yes | No |
| Image attachments | Yes; only a path into another app's session | Yes | Yes |
| PDF attachments | Yes; only a path into another app's session | Yes; read from its saved path | Yes; read from its saved path |
| Other file attachments (any type) | Yes; read from its saved path | Yes; read from its saved path | Yes; read from its saved path |
| Answer approvals and questions | Yes | Yes | Approvals, Allow or Deny only |
| Approvals for sessions started outside Orbit | Yes | After a one-time trust step | No |
| Sessions from other apps on the board | Yes | Yes | No |
| Reply into a session another app holds | Yes | Yes | No |
| Open a session in its app | Yes; the Claude app imports one Orbit started | Yes | No |
| Child sessions (fresh or fork) | Yes | Yes | Fresh, or a fork into Claude or ChatGPT |
| Computer use | Yes | Yes | No |
| MCP servers and plugins from your own setup | Yes | Yes | No |
| ! shell commands | Yes | Yes | Yes |
| Slash commands and skills from every provider | Yes | Yes | Yes |
| Skills anywhere in a message, not just first | Yes | Yes | Not yet tried |
| @ file mentions in the composer | Yes | Yes | Yes |
| Rename synced with the provider | Claude desktop, while running | Yes | Orbit only |
| Housekeeping (titles, update lines, decisions) | Yes | Yes; connector lookups run on Claude | Yes; connector lookups run on Claude |
| Tasks | Yes | Yes | Yes |
| Recovery after a restart | Yes | Yes | Yes |
| Worktree cleanup when marked done | Yes | Yes | Yes |
| Voice | Turn by turn | Live in Orbit sessions, else turn by turn | Turn by turn, not yet tried |

**Not supported**

- Other providers or surfaces: ChatGPT or Claude chat, Claude Cowork
- Windows and Linux: Orbit is macOS only
- Embedded terminals
- ChatGPT cloud tasks, mobile, or sync across machines
- Creating worktrees or branches (Orbit only cleans them up)
- Subagent threads as their own cards
- Answering questions or plans from Claude sessions started outside Orbit (answer them in that app)
- Search inside transcripts: search covers session titles, first messages, folders, goals, decisions, file names and run titles
- Notifications while Orbit is open (with Orbit closed, a Claude or Codex turn Orbit started posts one when it needs your approval)
- Gemini sessions started outside Orbit, and forking a Gemini session into Gemini
<!-- supported:end -->

## Requirements

- macOS 26 or later on Apple silicon.
- At least one of the agents Orbit drives, installed and signed in:

  | Agent | What Orbit runs | Where Orbit looks for it |
  | --- | --- | --- |
  | Claude Code | `claude` | the first `claude` on your shell's `PATH`, or `ORBIT_CLAUDE_BIN` |
  | Codex | the Codex CLI that ships inside the ChatGPT app | `/Applications/ChatGPT.app`, or `ORBIT_CODEX_BIN` |
  | Gemini | Google's Antigravity CLI, `agy` | the first `agy` on your shell's `PATH`, or `ORBIT_GEMINI_BIN` |

  On first launch Orbit shows which ones it found and links to the install page of any that are missing. **Settings >
  Providers > Check again** looks again after you install one.

## Install

Download the `.dmg` from the [latest release](https://github.com/Jinkxed/orbit/releases/latest), open it, and drag
Orbit to Applications.

Orbit updates itself from this repository's releases. It checks at launch, every four hours, and when you bring its
window to the front (at most every ten minutes), downloads an update in the background, then shows a green up arrow
beside the Settings gear; click it to restart into the new version. An update you don't restart for installs when you
quit. **Settings > General > Check for updates** checks on demand.

Orbit asks for no permissions up front; macOS asks as you need them (see [macOS permissions](#macos-permissions)).

### Verify your download

Every release is built from this repository by [a public GitHub Actions workflow](.github/workflows/release.yml),
signed with an Apple Developer ID and notarized by Apple. To check a copy yourself:

```sh
codesign --verify --deep --strict --verbose=2 /Applications/Orbit.app
spctl --assess --verbose=4 --type execute /Applications/Orbit.app
```

The first should end with `satisfies its Designated Requirement`, and the second should print:

```text
/Applications/Orbit.app: accepted
source=Notarized Developer ID
origin=Developer ID Application: CHAD DWAYNE UPTON (326USGX58V)
```

The bundle id is `com.jinkxed.orbit`. Each release's `latest-mac.yml` also lists the SHA-512 of its zip, which is what
Orbit's updater checks before installing.

## Where your data lives

Orbit doesn't keep your conversations in a format of its own. Each session is saved by the tool that ran it, in the
folders that tool's own apps read, so nothing is locked in: stop using Orbit and every session is still where those
tools expect it. **Settings > Export** shows the folders and opens each one in Finder.

| Sessions | Saved in | Reaching them without Orbit |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/<folder>/<session id>.jsonl`, written by `claude` itself | **Open in Claude** on the card hands one to the Claude desktop app, which imports it (see the note at the top). `claude --resume <session id>` in a terminal, run in the session's folder. |
| Codex | `~/.codex/sessions` and Codex's own index, written by `codex app-server` | Nothing to do: they appear in the ChatGPT app's Codex sidebar, and `codex resume` lists them. |
| Gemini | `~/.gemini/antigravity-cli/brain/<session id>/`, written by `agy` | `agy --resume <session id>` in a terminal. |
| Orbit's own data | `~/Library/Application Support/Orbit/Data` | See below. This is the only part that is Orbit's alone. |

Orbit's data folder holds:

- `orbit.db`, one plain SQLite file: the board (groups and pins), tasks, decisions, settings, search indexes, and Orbit's
  working copy of each session's messages. Any SQLite tool can read it.
- `scratch/`, `projects/` and `for-you/`: the folders that scratch sessions, goals and the Tasks session work in.
- `attachments/`: copies of the files you attach, readable only by your user account.
- `themes/`: your own theme files (see [Themes](#themes)).
- `skills/`: links to (or, for Gemini, copies of) the skills you've installed for each agent, so every agent can use
  them. Orbit never writes into the agents' own skill folders.
- `hooks/`, `run/`, `signals/`, `keepers/`: the approval hook script, the local sockets Orbit and its helpers talk over,
  and the logs of the helpers that keep sessions running while Orbit is closed.

Orbit clears data it no longer needs (finished task text, unreferenced attachments) after 90 days.

When the Tasks page runs on Codex, its session shows in the ChatGPT app's Codex sidebar as one thread in Orbit's
`for-you` folder, replaced each day. Titles, summaries and decisions run on threads Codex never lists.

To keep a separate data folder, set `ORBIT_HOME` before starting Orbit. Orbit also reads `ORBIT_USAGE=0` (stop reading
plan usage), Claude's `CLAUDE_CONFIG_DIR` and Codex's `CODEX_HOME` from the environment, besides the agent paths under
[Requirements](#requirements).

## Privacy and security

Orbit is a window onto tools that already run on your Mac with your accounts. It adds no service of its own: there is
no Orbit server, account or sign-in.

### What leaves your Mac

Model traffic goes through the agents' own command-line tools, to Anthropic, OpenAI or Google, under your plan and
their terms. Orbit itself makes these connections, and no others:

| Connection | When | Why |
| --- | --- | --- |
| GitHub (`github.com/Jinkxed/orbit` releases) | when Orbit checks for updates (see [Install](#install)) | checking for and downloading updates |
| Codex Cloud, through `codex cloud list` | when you open or refresh the Agents tab | listing your cloud tasks |
| ChatGPT Sites, through `codex app-server` and Codex's Sites connector | when you open or refresh the Sites tab | listing your ChatGPT Sites |
| Your site-hosting MCP servers, through `claude` (`mcp_call`) or `codex app-server` | when you open or refresh the Sites tab, and when you change a site's title or address there | listing and changing those sites |
| Your git remote, through `git push --delete` | when you mark a session done whose branch is already merged | deleting the merged branch |
| Apple, through macOS | the first time you dictate | macOS downloads its on-device speech model |
| OpenAI's realtime voice service, through `codex app-server` | only during a live voice conversation in a Codex session | live voice |

Orbit has no telemetry, analytics or crash reporting, and starts its Gemini sessions and housekeeping with `agy`'s
`--disable-telemetry` (the `agy usage` command it runs for the usage corner has no such flag). Links open in your
default browser; the app window itself never loads a web page.

### Model calls Orbit makes on your account

To keep the board useful, Orbit asks a small model for card titles, one-line updates, decisions, and whether a session
ended on a question for you. It uses a small model on the agent chosen in **Settings > General > Housekeeping**
(Haiku on Claude, Terra on Codex, Hydrogen on Gemini; your default agent unless you change it). On Codex and Gemini
these run on locked-down threads with no tools. Set it to **Off** and only approvals and question cards move sessions
to Needs you.

Two kinds of lookup always run on Claude: re-reading the state of Linear tickets your sessions mentioned, and checking
a goal's open questions against the Slack, Linear, Gmail, Granola or Google Drive connectors you've added to Claude.
Both may use only an allow-list of those connectors' read tools. Orbit has no connectors or OAuth of its own.

The Tasks page runs one session of its own (**Settings > Tasks**, where you can turn it off), which reads the endings
of your sessions' turns to suggest follow-ups. Usage readings use each agent's usage command and run no model.

### What Orbit changes on your Mac

Outside its own data folder, Orbit changes only these:

- **Approval hooks**, so you can answer approvals from Orbit for sessions started elsewhere. Orbit adds two entries
  tagged `# orbit-approval-box` to `~/.claude/settings.json` and one to `~/.codex/hooks.json`, keeping everything else
  in those files. Each runs a small Perl script in Orbit's data folder that forwards the request to Orbit over a local
  socket. When Orbit isn't running, the app's own prompt decides, and the Claude hook only leaves a marker in Orbit's
  data folder so Orbit can show the wait later. Codex asks you to trust the hook once in **Codex Settings > Hooks**.
  Turn either off in **Settings > Approvals**, which removes only Orbit's entries.
- **The `orbit://` link handler.** Each launch registers Orbit with macOS as the app that opens `orbit://` links, which
  agents use to link to a session.
- **Empty folders** in `~/.claude/projects` that Orbit's own scratch and housekeeping sessions leave behind are deleted.
- **Git worktrees and branches** of a session you mark done, as described in [Features](#and-the-rest).

The sessions you run can of course change anything their agent is allowed to. Orbit doesn't sandbox agents: **Auto**
uses each agent's own automatic mode (Claude's auto mode, Codex's workspace-write sandbox with review, Gemini asking
for every command), and **Full access** turns approvals off. Choose Full access only for work you'd let the agent do
unattended.

### macOS permissions

Orbit asks for nothing at launch and never asks for Full Disk Access. macOS prompts the first time a session touches
Documents, Desktop, Downloads, a removable drive or a network drive, and the first time you dictate (microphone and
speech recognition). If macOS blocks a folder, the thread says which and opens the right pane of System Settings.

### How the app is built

- Signed with an Apple Developer ID, notarized, and run under the hardened runtime.
- The window runs with context isolation and Chromium's sandbox, under a content security policy that loads only
  Orbit's own scripts.
- Electron's fuses are set so the app can't be run as plain Node, ignores `NODE_OPTIONS` and `--inspect`, loads only
  from its own archive, and checks that archive's integrity.
- Seven runtime dependencies, listed in [package.json](package.json): React and React DOM, React Router, Radix
  Dialog, Lucide icons, electron-updater and `ws`.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Themes

<p align="center">
  <img src="docs/media/appearance.png" width="900" alt="Settings, Appearance: a list of color themes with a live preview of the board and a thread">
</p>

**Settings > Appearance** has three lists, each with a live preview:

- **Color** for the whole app: Orbit's Default dark, Slate and Light, plus themes after popular editor themes (Cursor,
  GitHub, One Dark Pro, Dracula, Night Owl, Tokyo Night, Catppuccin, Nord, Solarized, Ayu and Atom One Light).
- **Text** for Markdown and code in threads: headings, emphasis, links, quotes, lists, tables and syntax colors.
- **Icons** for files and tool calls: Minimal or Colored.

### Add your own

Put a `.json` file in `~/Library/Application Support/Orbit/Data/themes/` (**Settings > Export > Orbit data > Show in
Finder** opens the data folder). Orbit watches the folder: a new or edited file shows up in Settings > Appearance at
once, where you pick it. A file holds one theme or an array of them, so one file can cover all three levels:

```json
[
  {
    "id": "harbor",
    "label": "Harbor",
    "level": "color",
    "kind": "dark",
    "data": {
      "--cx-gray-1000": "#0f1720",
      "--cx-gray-900": "#16202b",
      "--cx-gray-800": "#1d2935",
      "--cx-gray-750": "#253341",
      "--cx-blue-300": "#7cc4ff",
      "--cx-blue-400": "#4ea8f5"
    }
  },
  {
    "id": "harbor-text",
    "label": "Harbor",
    "level": "text",
    "data": {
      "--text-heading": "#7cc4ff",
      "--text-strong": "#f2c46d",
      "--text-link": "#4ea8f5"
    }
  },
  {
    "id": "harbor-icons",
    "label": "Harbor",
    "level": "icon",
    "data": {
      "*.md": "file-text sky",
      "*.ts": "file-code blue",
      "docs/": "folder amber",
      "*": "file"
    }
  }
]
```

Every theme has an `id` (up to 64 lowercase letters, digits and dashes, starting with a letter or digit), a `label`, a
`level` (`color`, `text` or `icon`) and `data`. Themes are data only; no code in a theme file runs.

- **Color** themes need a `kind`, `light` or `dark`, which also sets the window's native controls. `data` sets CSS
  custom properties. The easiest dark theme replaces Orbit's gray and accent palette as above: `--cx-gray-1000` (the
  window), `--cx-gray-900`, `--cx-gray-800` and `--cx-gray-750` (surfaces), `--cx-gray-500` and `--cx-gray-150`,
  `--cx-text-secondary`, `--cx-text-tertiary`, `--cx-border`, and the `--cx-blue-*`, `--cx-green-*`, `--cx-orange-*`
  and `--cx-red-*` accents. A light theme sets the `--bg-*`, `--fg-*` and `--border-*` tokens itself;
  [src/renderer/theme/color/](src/renderer/theme/color/) has every built-in theme to start from. `--host-claude`,
  `--host-codex` and `--host-gemini` color the providers' marks.
- **Text** themes may set only the `--text-*` variables. Any you leave out keep Orbit's colors, and
  `light-dark(#9a3412, #fdba74)` gives one value for light themes and one for dark.
  - `--text-` followed by one of: `body`, `heading`, `subheading`, `strong`, `em`, `del`, `link`, `code`, `code-block`, `quote`, `quote-rule`, `list-marker`, `table-head`, `user`, `tool-name`, `tool-target`
  - Syntax colors, `--text-syn-` followed by one of: `keyword`, `string`, `number`, `comment`, `function`, `type`, `property`, `variable`, `tag`, `attr`, `meta`, `added`, `removed`
- **Icon** themes map a pattern to an icon and an optional hue (`"file-code blue"`). An icon theme replaces the built-in
  one rather than adding to it: anything it doesn't match, and any icon or hue it misspells, draws the plain file icon.
  - Patterns: a whole file name (`package.json`), a prefix (`tsconfig*`), a suffix (`*.ts`, longest wins), any file
    (`*`), a folder (`src/`), any folder (`*/`), or a tool call, `tool:` followed by one of: `read`, `edit`, `search`, `list`, `command`, `web`, `agent`, `plan`, `other`
  - Icons, one of: `file`, `file-text`, `file-code`, `folder`, `folder-code`, `terminal`, `brackets`, `palette`, `browser`, `settings`, `image`, `database`, `git`, `package`, `lock`, `search`, `globe`, `people`, `checklist`, `tool`
  - Hues, one of: `blue`, `sky`, `amber`, `emerald`, `lilac`, `pink`, `orange`, `red`, `sand`

A file that isn't valid JSON or breaks one of these rules is skipped as a whole. A theme whose id is already taken at
its level (by a built-in theme or another file) is skipped on its own. Either way, Settings > Appearance says which
file and why.

## Build from source

You need Node 22, pnpm 9, and the Xcode Command Line Tools (`xcode-select --install`), which compile the speech helper.

```sh
pnpm install
pnpm dev             # run Orbit from source
pnpm typecheck && node --run test
pnpm package:local   # build dist/mac-arm64/Orbit.app, ad hoc signed, no certificate needed
```

A build from source uses the same data folder as an installed Orbit, and only one Orbit runs at a time. To try a build
on a throwaway data folder, run `ORBIT_HOME=$(mktemp -d) pnpm dev`; with `ORBIT_HOME` set, Orbit leaves the approval
hooks and the `orbit://` link handler alone.

### Signed builds from a fork

`pnpm package:local` is enough to run your own build on your own Mac. To publish signed, notarized releases from a fork
the way this repository does, through `.github/workflows/release.yml`:

1. Get an Apple Developer ID Application certificate and an App Store Connect API key.
2. Run `node scripts/release-secrets.mjs` (its header says how); it stores the five secrets the workflow needs on your
   fork, read from your `origin` (or `--repo owner/name`).
3. Change `owner` and `repo` under `publish` in `electron-builder.yml` to your fork, so your copies update from your
   releases.
4. Run `pnpm release`, which starts the workflow there. It builds your `origin/main` and tags the version when the
   release is published.

Without the secrets, a release stops before it builds and publishes nothing. A dry run (start the workflow by hand
with `dry_run` checked) needs no secrets and builds an unsigned dmg and zip.

## Working on the code

[AGENTS.md](AGENTS.md) is the guide for changing Orbit (written for the coding agents that build it), and
[docs/](docs/) has the product brief, the design notes for each feature, and the probes behind how Orbit talks to each
command-line tool. Bug reports and ideas are welcome in [Issues](https://github.com/Jinkxed/orbit/issues).

## License

[MIT](LICENSE), copyright 2026 Chad Upton. Orbit isn't affiliated with Anthropic, OpenAI or Google; Claude, Codex,
ChatGPT and Gemini are their trademarks.
