# Orbit as a signed Mac app with auto-update (TOOL-12)

> Superseded in part (Chad, 2026-12-03): the two-repo setup below (private `Jinkxed/orbit` source, public
> `Jinkxed/orbit-releases` for the workflow, releases and update feed, checked out with a deploy key) was replaced.
> `Jinkxed/orbit` itself is now public (MIT) and holds the source, `.github/workflows/release.yml`, the GitHub Releases
> and the update feed; its `main` is a squashed mirror that `scripts/worktree.mjs ship` publishes one commit per merge.
> Signing and notarization are unchanged. AGENTS.md (Releases) is current; the rest of this plan is kept as written.

For Chad. The how: package Orbit with electron-builder as a signed, notarized macOS app (`com.jinkxed.orbit`), built on
the public `Jinkxed/orbit-releases` repo's free GitHub Actions runners, updating itself from that repo's Releases.
Out of scope: Windows (its own ticket later), the Mac App Store, Linux.

## Decided (Chad, 2026-12-02)

- Source in private `Jinkxed/orbit` (origin of the main checkout), releases and update feed in public
  `Jinkxed/orbit-releases`. Never section4-ed.
- The release workflow runs on `orbit-releases`, started only by `workflow_dispatch` (from `pnpm release`), never by a
  pull request. It checks out the private repo with a read-only fine-grained token. Public logs are accepted.
- Mac only. Bundle id `com.jinkxed.orbit`, product name Orbit.
- Orbit owns its own data path: `~/Library/Application Support/Orbit/Data`, not `~/Documents/orbit`. No Full Disk Access or
  folder access up front. Folder access is asked for when a session needs it: Info.plist usage strings let macOS
  prompt, and when a session is refused anyway Orbit says so and links to the Privacy settings.
- The design system: only what Orbit uses, copied into Orbit's own module. No snapshot of the whole package, no sync
  script.
- Updates: check at launch and every 4 hours, download in the background, a small "Restart to update" banner; an
  update not taken installs when Orbit quits.

## Findings that shape the work

- `@section/design-system` is `link:` to an absolute path in `../section`; CI cannot see it. Orbit uses about 25
  components, the icon barrel (a handful of glyphs), and five CSS files (tokens, styles, base, fonts, legacy tokens).
- Data root `~/Documents/orbit` holds the live DB (13 MB plus WAL), attachments, hooks, the approval socket, themes,
  backups and bakeoff output. `events.payload` holds 45 absolute attachment paths under it.
- Electron's dev `userData` is `~/Library/Application Support/orbit`, the same folder as the packaged `Orbit` on a
  case-insensitive volume, so dev and packaged share one data root and one single-instance lock.
- There is no single-instance lock today: two Orbits could share one DB and fight over the approval socket.
- The speech helper resolves under `app.getAppPath()`, which is inside `app.asar` when packaged and cannot be executed.
  The approval forwarder is inlined with `?raw`, so it needs no bundling.
- CLIs are found through a login shell (`loginShellLookup`), so a Finder launch still finds `claude`, `codex`, `agy`.
- No app icon exists.
- electron-builder 26.18 (stable) is used. Its update manifests are not signed, so no Ed25519 key. Notarization uses an
  App Store Connect API key (`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_TEAM_ID`).

## Workstreams

### A. Orbit's design system module (subagent, own worktree)

1. Inventory every symbol and CSS file Orbit imports from `@section/design-system`, and their transitive imports
   inside the package.
2. Copy exactly that into `src/design-system/` (components, hooks, the used icons only, the CSS and the font files the
   CSS references). Keep the source as is apart from import paths.
3. Import it as `@orbit/design-system` (tsconfig paths and a vite alias). Every `@section/design-system` import in
   `src/` moves to it.
4. Remove the `link:` dependency, the `dedupe`, `optimizeDeps` and `fs.allow` entries that existed only for the link,
   and add any npm dependencies the copied code needs.
5. Verify: `pnpm typecheck && pnpm test` green; `grep -r section/design-system src` empty; screenshots of the board, a
   thread and Settings through the renderer fixture preview, compared with the same screens on `main`.

### B. Main process for a packaged app (subagent, own worktree)

1. Data root: `orbitHome()` defaults to `~/Library/Application Support/Orbit/Data` (ORBIT_HOME still overrides). A Data
   folder, because Electron fills its userData (`~/Library/Application Support/Orbit`) with its own caches. Orbit
   never reads `~/Documents` at launch. `~/Documents/orbit` moves once with `pnpm move-data-root`
   (`scripts/move-data-root.ts` over `src/main/dataRootMove.ts`), run with Orbit quit: refused, moving nothing, while
   any process has the old or new `orbit.db` or its WAL open (lsof required), or when the new root already exists.
   `pnpm move-data-root --replace` sets an existing new root aside whole beside it as `replaced-data-<time>/` (never
   deleted). The old root is then renamed in one step, and the DB's absolute paths (path columns and `events.payload`
   "path" keys) are rewritten in one transaction. A rename or rewrite that throws is undone (the old root renamed
   back, the set-aside restored), so nothing is half done. With no old `orbit.db` it touches nothing. Tests cover each
   refusal, the set-aside, both rollbacks, the rewrite and the script itself.
2. Single-instance lock: a second launch focuses the first window (and hands over an `orbit://` link). A dev launch
   asks again for up to 5 s (electron-vite's hot restart starts it while the old process quits) and says why it quits
   when the old one keeps the lock. The launch opens IPC, the window and the Dock handler, then lets links open, before
   it waits for the terminal's PATH; only CLI work waits for it (`launchInOrder`), and of the restart check only Codex
   reads. Every launch on the real data root, dev or packaged, adopts the terminal's PATH (`adoptTerminalPath`, one
   shell read); CLIs are then found in-process on that PATH (`findOnPath`), never through a second shell.
3. Speech helper path: `process.resourcesPath/bin/orbit-speech` when packaged, the app root in dev.
4. Updater: `src/main/updater.ts` with electron-updater (GitHub provider, `Jinkxed/orbit-releases`), off in dev and
   smoke. Checks at launch and every 4 hours, downloads in the background, `autoInstallOnAppQuit`. Sends the state to
   the renderer; `orbit:update:install` restarts into the update. Renderer: a small "Restart to update" banner (version
   shown), in the design system's existing banner/notice style. Tests on the state machine with a fake updater.
5. Folder access: when a run's tool output says "Operation not permitted" for a path under a macOS-protected folder
   (Desktop, Documents, Downloads), the session shows a notice naming the folder with an "Open Privacy
   settings" button (`x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders`). Removable and
   network volumes keep their usage strings (macOS still asks) but are not named in the thread. Tests on the detector.

### C. Packaging and release (lead)

1. `electron-builder.yml`: appId, productName, `mac` dmg+zip, arm64 and x64 (universal decided at build time if size
   allows), hardened runtime, entitlements (JIT, unsigned executable memory, audio input), `extendInfo` with
   `CFBundleURLTypes` for `orbit` and the microphone, speech and folder usage strings, `extraResources` for
   `resources/bin/orbit-speech`, `publish` to github `Jinkxed/orbit-releases`, notarize on.
2. App icon in `build/icon.icns` (replaceable; flagged to Chad).
3. `scripts/release.mjs` (`pnpm release <patch|minor|major>`): clean tree on `main`, bump the version, commit and tag,
   push to origin, `gh workflow run release.yml -R Jinkxed/orbit-releases -f ref=<tag>`, then print the run URL.
4. `orbit-releases/.github/workflows/release.yml`: `workflow_dispatch` only, `macos-latest`, checkout the private repo at
   the ref with `ORBIT_SOURCE_TOKEN`, pnpm install, `pnpm build`, import the Developer ID p12 into a temp keychain,
   write the API key, `electron-builder --mac --publish always` with `GH_TOKEN` (a token that can write releases on
   orbit-releases).
5. `scripts/release-secrets.mjs`: sets the repo secrets from `~/.orbit-signing` with `gh secret set` once Chad's Apple
   files exist.
6. AGENTS.md and CLAUDE.md: origin exists now; `ship` pushes `main` to origin after the merge; how to release.
7. Verify locally: `electron-builder --mac --dir` with ad hoc signing (`-c.mac.identity=-`), launch the .app, smoke
   (`ORBIT_SMOKE=1`), check `Info.plist` for the URL scheme and usage strings, `codesign -dv`, and that the speech
   helper runs from Resources.

## After Chad's Apple credentials

Import the certificate, set the secrets, run the first release (0.1.0) from CI, download the dmg, `spctl -a -vv` and
`stapler validate`, install, then publish 0.1.1 and watch the installed 0.1.0 update itself.
