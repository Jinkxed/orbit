<p align="center">
  <img src="build/AppIcon.icon/Assets/Vortex.svg" width="112" alt="Orbit app icon">
</p>

<h1 align="center">Orbit</h1>

<p align="center">
  One Mac app for your Claude Code, Codex, Gemini and Copilot sessions.<br>
  It drives the command-line tools you already use and pay for, and keeps every session where those tools keep it.
</p>

<p align="center">
  <a href="https://github.com/section4-ed/orbit/releases/latest/download/Orbit.dmg"><strong>Download for Mac</strong></a> ·
  <a href="https://apps.apple.com/us/app/orbit-ai-workspace/id6849366180"><strong>Get Orbit for iPhone</strong></a> ·
  <a href="docs/provider-support.md">Provider comparison</a> ·
  <a href="docs/using-orbit.md">User guide</a> ·
  <a href="docs/plan.md">Plan</a> ·
  <a href="docs/privacy.md">Privacy and security</a>
</p>

<p align="center">
  <a href="https://github.com/section4-ed/orbit/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/section4-ed/orbit?label=release"></a>
  <img alt="macOS 26 or later on Apple silicon" src="https://img.shields.io/badge/macOS-26%2B%2C%20Apple%20silicon-black">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/site/media/board-light.png">
  <img alt="Orbit’s Home board with Previous work folded, the Pricing launch group in Recent, and sessions in Working and Needs you" src="docs/site/media/board-dark.png">
</picture>

## What it is

Orbit puts Claude Code, Codex, Gemini and GitHub Copilot sessions on one board, sorted by what needs your attention.
Start or resume work with any of the four Mac providers. Orbit runs their local tools under your existing sign-ins
and keeps session history where each tool saves it. [Copilot](docs/copilot.md) runs interactive sessions in one
folder with Manual permissions and uses the tools and connectors configured in its CLI.

Use [Plan](docs/plan.md) to organize a meeting day and [Agents](docs/agents-portfolio.md) to review scheduled work.
[Shifts](docs/using-orbit.md#organize-tasks-and-run-a-shift) run queued work while Orbit is running, even with its
window closed. Night shift scheduling is opt-in. You can also start a group by hand. Tasks use separate worktrees
when Git has a current commit. In a non-Git folder or a repository without a commit, tasks edit the chosen folder directly.

As an experiment, your ChatGPT dot can join the board as one ongoing session. It works through ChatGPT's unpublished
interface on your Codex sign-in, so it may stop working.

[Compare providers](docs/provider-support.md) or read the [user guide](docs/using-orbit.md) for board approvals, side sessions, delegation, Shifts and usage.
See the [release notes](https://github.com/section4-ed/orbit/releases) for individual changes.

## Plugins

An experimental Orbit plugin adds a tab and an action on Home session cards. In **Settings → Plugins** you can
[review and install a release](docs/using-orbit.md#manage-plugins). Start with the [plugin API](docs/plugins.md)
to build your own or explore the Linear example in the sibling `orbit-plugins` repository.

## Requirements

- macOS 26 or later on Apple silicon.
- At least one of the agents Orbit drives, installed and signed in:

  | Agent | What Orbit runs | Where Orbit looks for it |
  | --- | --- | --- |
  | Claude Code | `claude` | the first `claude` on your shell's `PATH` or in `~/.local/bin` (where Orbit's Install puts it), or `ORBIT_CLAUDE_BIN` |
  | Codex | the Codex CLI that ships inside the ChatGPT app | `/Applications/ChatGPT.app`, or `ORBIT_CODEX_BIN` |
  | Copilot | GitHub Copilot CLI | the first `copilot` on your shell's `PATH`, or `ORBIT_COPILOT_BIN` |
  | Gemini | Google's Antigravity CLI, `agy` | the first `agy` on your shell's `PATH` or in `~/.local/bin` (where Orbit's Install puts it), or `ORBIT_GEMINI_BIN` |

  On first launch, Orbit shows which providers it found. You can install Claude Code and `agy` from their own
  installers, the ChatGPT app from OpenAI, and the [Copilot CLI](docs/copilot.md) with Homebrew. For Copilot sign-in,
  run `copilot login` in Terminal. Choose at least one installed provider and a default model for new sessions.
  Setup also lets you review defaults for navigation, sessions, housekeeping and Tasks.

  Optionally, an OpenRouter key runs Codex sessions on OpenRouter's Auto and Auto Code models: paste it in
  Settings › Providers (Orbit keeps it in the macOS Keychain) or set `OPENROUTER_API_KEY` in your shell. Codex still
  needs its ChatGPT sign-in.

## Install

[Download Orbit for Mac](https://github.com/section4-ed/orbit/releases/latest/download/Orbit.dmg), open the disk image,
and drag Orbit to Applications. When the copy finishes, open Orbit from Applications.

Orbit updates itself from this repository's releases. It downloads an update in the background and shows a green
up arrow beside the Settings gear. Choose **Settings → General → Check for updates** to check manually.
**Restart to update** checks for a newer release before installing. macOS asks permission the first time a session
needs a protected folder or you dictate.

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

## Privacy and security

Orbit has no telemetry, analytics or crash reporting, and no Orbit account or server. Model traffic goes through
each agent's own tool, under your plan. Provider connectors and reviewed Orbit plugins have their own access
controls. Read [what leaves your Mac and how to remove local records](docs/privacy.md). To report a
vulnerability, see [SECURITY.md](SECURITY.md).

## Orbit for iPhone

[Get Orbit for iPhone on the App Store](https://apps.apple.com/us/app/orbit-ai-workspace/id6849366180). Check eligible Claude, Codex and Gemini sessions, reply by typing or dictation, listen to responses and start Auto sessions in an eligible project or Scratch. Supported versions on both devices add optional controls for pins, shift results, task capture and running eligible agents you’ve already approved.

The companion requires iOS 17 or later and Orbit on an Apple silicon Mac running macOS 26 or later. Keep the Mac awake, connected and running Orbit. On the Mac, open **Settings → Mobile → Pair iPhone** to start QR pairing. See [Connect an iPhone](docs/using-orbit.md#connect-an-iphone) for setup, version requirements and pairing recovery.

## Build from source

You need Node 24 (24.15.0 or later), pnpm 9, and the Xcode Command Line Tools (`xcode-select --install`), which compile the speech helper. Packaging and the optional mobile helpers also need Go 1.27.5. Packaging compiles the shared Mac and iPhone icon with Xcode 26 or later. If the command line tools are selected, set `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` for the packaging command.

```sh
pnpm install
pnpm build:mobile    # optional for development, included in packaging
pnpm dev             # run Orbit from source
pnpm typecheck && node --run test
pnpm package:local   # build dist/mac-arm64/Orbit.app, ad hoc signed, no certificate needed
```

A build from source uses the same data folder as an installed Orbit, and only one Orbit runs at a time. To try a build
on a throwaway data folder, run `ORBIT_HOME=$(mktemp -d) pnpm dev`; with `ORBIT_HOME` set, Orbit leaves the approval
hooks and the `orbit://` link handler alone.

To build or test the iPhone app from source, see the [iPhone development guide](tests/main/mobile/README.md#build-and-run).

### Signed builds from a fork

`pnpm package:local` is enough to run your own build on your own Mac. To publish signed, notarized releases from a fork
the way this repository does, through `.github/workflows/release.yml`:

1. Get an Apple Developer ID Application certificate and an App Store Connect API key.
2. Run `node scripts/release-secrets.mjs` (its header says how); it stores the five secrets the workflow needs on your
   fork, read from your `origin` (or `--repo owner/name`).
3. Change `owner` and `repo` under `publish` in `electron-builder.yml` to your fork, so your copies update from your
   releases, and `TEAM_ID` in `.github/workflows/release.yml` to your Apple team ID (the one in your certificate's
   name), which the workflow checks the app is signed by before it publishes.
4. Run `pnpm release`, which starts the workflow there. It builds your `origin/main` and tags the version when the
   release is published. Once the secrets are set, the release tick (`.github/workflows/release-tick.yml`) also starts
   a patch release when you push to `main` and when a release run ends, whenever `main` has unreleased changes beyond
   docs; GitHub leaves workflows off in a fork until you turn them on in its Actions tab.

Without the secrets, a release stops before it builds and publishes nothing. A dry run (start the workflow by hand
with `dry_run` checked) needs no secrets and builds an unsigned dmg and zip.

## Working on the code

Start with the [contributor map](docs/architecture.md) to trace a feature from search to execution.
[AGENTS.md](AGENTS.md) is the guide for changing Orbit (written for the coding agents that build it), and
[docs/](docs/) has the product brief, the design notes for each feature, the probes behind how Orbit talks to each
command-line tool, and the website's source (`docs/site`). Bug reports and ideas are welcome in
[Issues](https://github.com/section4-ed/orbit/issues).

## License

[MIT](LICENSE), copyright 2026 Chad Upton. Orbit isn't affiliated with Anthropic, OpenAI, Google, GitHub or OpenRouter.
Claude, Codex, ChatGPT, Gemini, GitHub Copilot and OpenRouter are trademarks of their respective owners.
