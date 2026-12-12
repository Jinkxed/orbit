<p align="center">
  <img src="build/icon.png" width="112" alt="Orbit app icon">
</p>

<h1 align="center">Orbit</h1>

<p align="center">
  One Mac app for your Claude Code, Codex and Gemini sessions.<br>
  It drives the command-line tools you already use and pay for, and keeps every session where those tools keep it.
</p>

<p align="center">
  <a href="https://jinkxed.github.io/orbit/"><strong>Website</strong></a> ·
  <a href="https://github.com/Jinkxed/orbit/releases/latest"><strong>Download for Mac</strong></a> ·
  <a href="https://jinkxed.github.io/orbit/features.html">Features</a> ·
  <a href="https://jinkxed.github.io/orbit/themes.html">Themes</a> ·
  <a href="https://jinkxed.github.io/orbit/#privacy">Privacy and security</a>
</p>

<p align="center">
  <a href="https://github.com/Jinkxed/orbit/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Jinkxed/orbit?label=release"></a>
  <img alt="macOS 26 or later on Apple silicon" src="https://img.shields.io/badge/macOS-26%2B%2C%20Apple%20silicon-black">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/site/media/board-light.png">
  <img alt="Orbit's board: sessions from Claude, Codex and Gemini in four columns, Previous work, Recent and Idle, Working, and Needs you, with three sessions from different projects grouped as Pricing launch" src="docs/site/media/board-dark.png">
</picture>

## What it is

Orbit puts every Claude Code, Codex and Gemini session on one board, sorted by what it needs from you (an approval, a
question, or nothing yet), and lets you answer, continue or start work in any of the three from the same window. It runs
the official `claude`, `codex` and `agy` tools signed in to your own accounts, so there are no API keys, no new account
and no Orbit server, and each session stays where its own tool saves it.

Shifts run work while you're away. Queue tasks from any prompt box or the Shifts tab into tonight's Night shift (its time is
set in Settings) or a group you start by hand; each runs as an ordinary session on the model you pick, in a git worktree
of its project on a local branch of its own, with an optional check such as your tests. A morning brief lists what needs
you, what failed its check and what got done. Shifts start while Orbit is running, also with its window closed. A week
after a shift ends, Orbit removes each task's worktree and check logs; work nobody took is committed onto its branch
first, and that branch stays until its work is merged.

As an experiment, your ChatGPT dot can join the board as one ongoing session. It works through ChatGPT's unpublished
interface on your Codex sign-in, so it may stop working.

The [website](https://jinkxed.github.io/orbit/) shows it in action: [every feature](https://jinkxed.github.io/orbit/features.html),
including what it supports per agent and where your data lives, and the [themes](https://jinkxed.github.io/orbit/themes.html),
including how to add your own.

## Requirements

- macOS 26 or later on Apple silicon.
- At least one of the agents Orbit drives, installed and signed in:

  | Agent | What Orbit runs | Where Orbit looks for it |
  | --- | --- | --- |
  | Claude Code | `claude` | the first `claude` on your shell's `PATH` or in `~/.local/bin` (where Orbit's Install puts it), or `ORBIT_CLAUDE_BIN` |
  | Codex | the Codex CLI that ships inside the ChatGPT app | `/Applications/ChatGPT.app`, or `ORBIT_CODEX_BIN` |
  | Gemini | Google's Antigravity CLI, `agy` | the first `agy` on your shell's `PATH` or in `~/.local/bin` (where Orbit's Install puts it), or `ORBIT_GEMINI_BIN` |

  On first launch Orbit shows which ones it found and can install any that are missing: Claude Code and `agy` from
  their own installers, the ChatGPT app from OpenAI.

  Optionally, an OpenRouter key runs Codex sessions on OpenRouter's Auto and Auto Code models: paste it in
  Settings › Providers (Orbit keeps it in the macOS Keychain) or set `OPENROUTER_API_KEY` in your shell. Codex still
  needs its ChatGPT sign-in.

## Install

Download the `.dmg` from the [latest release](https://github.com/Jinkxed/orbit/releases/latest), open it, and drag
Orbit to Applications. Orbit updates itself from this repository's releases: it downloads an update in the background
and shows a green up arrow beside the Settings gear to restart into it. Orbit asks for no permissions up front; macOS
asks the first time a session needs a protected folder or you dictate.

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

Orbit has no telemetry, analytics or crash reporting, and no server, account or connectors of its own. Model traffic
goes through each agent's own tool, under your plan. The website lists
[every connection Orbit makes and every file it changes](https://jinkxed.github.io/orbit/#privacy). To report a
vulnerability, see [SECURITY.md](SECURITY.md).

## Build from source

You need Node 24, pnpm 9, and the Xcode Command Line Tools (`xcode-select --install`), which compile the speech helper.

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
   release is published. Once the secrets are set, the release tick (`.github/workflows/release-tick.yml`) also starts
   a patch release when you push to `main` and when a release run ends, whenever `main` has unreleased changes beyond
   docs; GitHub leaves workflows off in a fork until you turn them on in its Actions tab.

Without the secrets, a release stops before it builds and publishes nothing. A dry run (start the workflow by hand
with `dry_run` checked) needs no secrets and builds an unsigned dmg and zip.

## Working on the code

[AGENTS.md](AGENTS.md) is the guide for changing Orbit (written for the coding agents that build it), and
[docs/](docs/) has the product brief, the design notes for each feature, the probes behind how Orbit talks to each
command-line tool, and the website's source (`docs/site`). Bug reports and ideas are welcome in
[Issues](https://github.com/Jinkxed/orbit/issues).

## License

[MIT](LICENSE), copyright 2026 Chad Upton. Orbit isn't affiliated with Anthropic, OpenAI, Google or OpenRouter;
Claude, Codex, ChatGPT, Gemini and OpenRouter are their trademarks.
