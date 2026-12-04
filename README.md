# Orbit

Orbit is a macOS app that runs and organizes your Claude Code, Codex and Gemini sessions in one window. It drives the
command-line tools you already have installed and signed in to, so every session runs on your own accounts and is
saved where those tools keep their sessions.

## What it does

- **One board for every session.** Sessions sit in columns by what they need: Needs you (a question or approval is
  waiting on you), Working, Recent, and Previous work. Sessions started outside Orbit, in a terminal or in the Claude
  and ChatGPT apps, show up there too.
- **Goals.** Name an outcome, open it as a tab, and keep the sessions, decisions and files for it together, so you can
  come back a week later and see where you left off.
- **One composer for all three agents.** Continue a session, hand the work to a different agent with the goal's
  context, ask another agent for a second opinion, or have one review another's work.
- **Tasks.** A follow-up list Orbit keeps from what your sessions finish with, so deferred work does not get lost.
- **Dictation.** Talk instead of typing; speech is transcribed on your Mac.

## Requirements

- macOS 26 or later on Apple silicon.
- At least one of the agents Orbit drives, installed and signed in:

  | Agent | What Orbit runs | Where Orbit looks for it |
  | --- | --- | --- |
  | Claude Code | `claude` | the first `claude` on your shell's `PATH`, or `ORBIT_CLAUDE_BIN` |
  | Codex | the Codex CLI that ships inside the ChatGPT app | `/Applications/ChatGPT.app`, or `ORBIT_CODEX_BIN` |
  | Gemini | Google's Antigravity CLI, `agy` | the first `agy` on your shell's `PATH`, or `ORBIT_GEMINI_BIN` |

  Orbit shows which ones it found, and you can check again after installing one.

## Install

Download the `.dmg` from the latest [release](https://github.com/Jinkxed/orbit/releases/latest), open it, and drag
Orbit to Applications. Releases are signed and notarized. Orbit updates itself from this repository's releases: it
checks at launch and every four hours, downloads an update in the background, then shows a green up arrow beside the
**+** that restarts into it; an update you don't restart for installs when you quit.

macOS asks for folder access (Documents, Desktop, Downloads, external drives) the first time a session works in one of
those folders, and for the microphone the first time you dictate. Orbit asks for nothing up front.

## Build from source

You need Node 22, pnpm 9, and the Xcode Command Line Tools (`xcode-select --install`), which compile the speech helper.

```sh
pnpm install
pnpm dev             # run Orbit from source
pnpm typecheck && pnpm test
pnpm package:local   # build dist/mac-arm64/Orbit.app, ad hoc signed, no certificate needed
```

A build from source uses the same data folder as an installed Orbit, and only one Orbit runs at a time. To try a build
on a throwaway data folder, run `ORBIT_HOME=$(mktemp -d) pnpm dev`.

## Signed builds from a fork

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

## Where your data lives

Orbit doesn't keep the conversations in a format of its own. Each session is saved by the CLI that ran it, in the
folders the vendors' own apps read, so nothing is locked in: stop using Orbit and every session is still where those
tools expect it. **Settings > Export** shows the folders Orbit uses and opens each one in Finder.

| Sessions | Saved in | Reaching them without Orbit |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/<folder>/<session id>.jsonl`, written by `claude` itself | `claude --resume` in a terminal lists and resumes them. The Claude desktop app lists only sessions it started, so Orbit's sessions aren't in its sidebar on their own. **Help > Troubleshooting > Import Claude Code CLI Sessions…** imports them, with their history, and skips any already in the list. |
| Codex | `~/.codex/sessions` (rollouts) and Codex's own index, written by `codex app-server` | Nothing to do: they show up in the ChatGPT app's Codex sidebar beside the threads started there, and `codex resume` lists them. |
| Orbit's own data | `~/Library/Application Support/Orbit/Data/orbit.db`, one SQLite file | Goals, the board, to-dos, decisions, and Orbit's working copy of each session's messages. This is the only part that is Orbit's alone; it is plain SQLite and readable with any SQLite tool. |

What Orbit adds to the Codex sidebar, and what it doesn't:

- **Sessions you start in Orbit** appear there like any other Codex thread. That is intended: they are your sessions.
- **Housekeeping** (titles, summaries, decisions) runs on ephemeral threads, which Codex never lists.
- **Tasks**, when it runs on Codex, keeps one thread at a time in the `~/Library/Application Support/Orbit/Data/for-you` folder, replaced
  each day (and when its provider or model changes). A replaced thread is archived; an archive that fails is retried
  the first time Tasks runs after the next launch.
- **Orbit's own checks** (the live tests and acceptance runs) archive the threads they create. `pnpm codex:tidy`
  archives any left behind in temp folders. Archived threads stay in the Codex app's archived list and can be restored
  from there.

The Claude desktop app's side was checked against the installed app on 2026-12-02, and the Codex sidebar was confirmed
on 2026-11-25. If either vendor changes how its app finds sessions, `docs/feasibility.md` has the probes to rerun.

## Working on the code

[AGENTS.md](AGENTS.md) is the guide for changing Orbit (written for the coding agents that build it), and
[docs/](docs/) has the product brief and the probes behind how Orbit talks to each CLI.

## License

[MIT](LICENSE), copyright 2026 Chad Upton.
