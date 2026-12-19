# Session Shortcut packaged acceptance

Use a clean local revision with Node 24 and pnpm 9.15.4. Install dependencies in the Orbit checkout and in `examples/session-shortcut`. On macOS, build an ad hoc candidate with `pnpm package:local`. Record the candidate's source revision from this checkout.

```sh
node --experimental-transform-types --import ./scripts/ts-resolve.mjs \
  scripts/plugin-acceptance.ts --binary dist/mac-arm64/Orbit.app/Contents/MacOS/Orbit --fixtures
```

The runner starts the packaged executable directly. Orbit validates a fresh owned temporary directory and uses separate Orbit, Electron, and provider profiles. The runner seeds two synthetic conversations and a local ticket. Fixture responses come from the GitHub transport adapter only. The installed application, actual provider config, and real Orbit profile are outside the run.

The JSON receipt records the checkout revision, executable hashes, fixture SHA-256 values, and required results. The runner removes its disposable profile and leaves the receipt in the path printed on completion. It fails if a required check is missing, if the executable changes, or if a Settings, Home, archive, denial or recovery check fails.

After the separately authorized public publication, substitute `--public <v1-release-url> <v2-release-url>` for `--fixtures`. That mode fetches actual GitHub metadata and records the two repository/owner IDs, asset IDs, and digests. Fixture-only denial and invalid-archive results belong to the engineering receipt.

For a private release, use `--private <v1-release-url> <v2-release-url>` with GitHub CLI installed and signed in on github.com. Choose the matching **Review with GitHub CLI** button for a manual test. The runner gives only the CLI access to its normal home, then verifies the displayed account, publisher, repository and version before confirmation. It simulates a signed-out CLI, changed account and revoked access during separate update confirmations without altering the real login. Successful installs use the real CLI and release assets. Rollback and relaunch must work with the CLI unavailable. The receipt includes account and release identities, so keep it private.

To separately replay the release bytes through fixtures, download each exact tag's `orbit-plugin.zip` with an authorized GitHub CLI session and verify the GitHub SHA-256 digest. Store the downloads as `v1.0.0/orbit-plugin.zip` and `v1.1.0/orbit-plugin.zip` under a single directory. Set `ORBIT_PLUGIN_ACCEPTANCE_ARCHIVE_DIR` to that directory and run in `--fixtures` mode. The runner compares each download byte-for-byte with the reproducible build and supplies the downloaded bytes at the fixture transport boundary. GitHub authentication stays with the download command. This verifies private delivery separately from the packaged install lifecycle.
