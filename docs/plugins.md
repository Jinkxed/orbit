# Orbit plugin API 0.0.1 (experimental)

The API is experimental until 1.0. Permissions and methods may change between versions. Set `"orbitApi": "0.0.1"` in your manifest and test against the matching host before publishing. Rebuild plugins that previously targeted `^1.0.0` and review their permissions again.

A plugin ships a local JavaScript view. Orbit supplies a tab, one action on Home session cards, and the user controls for installation and removal. A fresh profile loads no plugins.

## Build a view

Start with [Session Shortcut](../examples/session-shortcut/README.md). Its two example releases exercise updates using the same API. The plugin's own `version` matches the version in its GitHub release tag. The independent `orbitApi` range must accept `0.0.1`.

Publish a stable GitHub release with one `orbit-plugin.zip` asset. Put `manifest.json` at the root of the ZIP and the JavaScript bundle at the manifest's `view` path. Bundle styles and dependencies locally. The archive limit is 4 MiB, the manifest limit is 16 KiB, and the script limit is 2 MiB.

Plugin source files can live anywhere in the repository. To publish several plugins from one repository, use a separate release for each plugin and version. Name each tag `<manifest-id>-v<version>`, for example `session-shortcut-v1.0.0` and `notes-v1.0.0`. Each release carries its own `orbit-plugin.zip`. Orbit checks both the ID and version against the manifest. Plain tags such as `v1.0.0` and `1.0.0` also work.

In **Settings → Plugins**, paste the exact release URL, for example `https://github.com/example/shortcut/releases/tag/v1.0.0`. Review the publisher, repository, contributions and any permissions before installing. Private releases can use the signed-in GitHub CLI. Orbit verifies the release identity and digest again at confirmation. Orbit tracks each plugin by GitHub repository, owner and manifest ID. Each has its own approval, saved data and rollback version. To update one, supply a release with the same identity and a newer version.

## View boundary

Register a callback with `window.orbitPlugin.views.onOpen`. A tab receives `{ kind: 'tab', theme }`. A Home action receives `{ kind: 'action', theme, token }`. Orbit owns the control that redeems the short-lived return token. The view runs in a sandboxed, isolated Electron session, with no Node.js integration, native Orbit bridge, direct network requests or background process.

## Optional access to session cards and connector reads

Omit both `grants` and `connector` for a basic view. The experimental API also supports a single opt-in permission set. List all three grants in order.

| Grant | Access |
| --- | --- |
| `sessions.cardData` | Projected session families, including titles, activity, commands, folders, costs and displayed ticket information |
| `sessions.interactive` | Save account-scoped links and preferences, publish labels, open sessions and propose context for a new session |
| `connectors.read:codex-reads` | Approved reads through a Codex connection with a verified workspace and user |

Review the [profile schema](../src/shared/plugins/connector.ts) and [synthetic profile](../tests/main/plugins/sampleConnector.ts). The manifest specifies the connector name, HTTPS origin, resource path, workspace and self probes, item lookup and read operations. Orbit prefixes operation names with the connector name. Every tool must advertise read-only, non-destructive access on the same connection.

Each operation declares exact argument variants. A variant supplies literal values or constrained selectors and a list of permitted response fields. Dotted paths select nested leaves. The optional `self` list filters membership to the verified user. A `remember` field can supply an `observed` selector for a subsequent read. Paged operations specify a row property. Orbit exchanges provider cursors for single-use tokens bound to that query.

Approval binds the source, grants and profile to Orbit's policy. Local approval also binds the decision to this Mac and Orbit data directory. A changed profile needs fresh approval. Disabling a plugin closes its view. Removal offers a choice about retaining saved plugin data and leaves conversations intact.

### Independent signed approvals

For signed approval, keep the pinned Ed25519 public key in `connector-trust/reviewer.pem` under the Orbit data directory. Each reviewed payload has its own `connector-trust/<digest>.sig`. The digest is the lowercase SHA-256 hex of the exact UTF-8 payload passed to the signer, including Orbit’s policy, the source key, grants and connector profile. Store the raw 64-byte signature in that file. Replacing a shared `profile.sig` is no longer supported. Removing one signature withdraws that approval without changing sibling approvals.

## Working with an approved view

Use `window.orbitPlugin.projects.call(method, input)` with the [TypeScript declarations](../examples/orbit-projects-v0.0.1.d.ts). Validate replies before displaying data. The [host implementation](../src/main/plugins/projects.ts) defines the request shapes.

1. Call `connect` for the current identity, session snapshot, stored records and optional Home target. References are opaque to plugins. Call `snapshot` for updated cards.
2. Call `read` with `{ operation, args }`. Supply a returned cursor only to continue that exact query. Account or permission loss ends the activation.
3. Call `save` with the last record revision, link book and optional preferences and anchor. A conflict requires reloading. Call `labels` with a list of session references and text. Clickable references must match a connector result and Orbit checks the destination again when clicked on Home.
4. A user gesture can open a known conversation with `open`, follow a verified URL with `external`, or return from a Home action with `close`.
5. A gesture can also start `beginContext`. Use `contextRead` for all prerequisites, including the reads that supply observed selectors and page cursors. Each `beginContext` starts with empty evidence so Orbit can repeat those reads at Send. A prerequisite from ordinary browsing or an earlier draft must be fetched again before preview. Then call `compose` with a title, reference text and a verified target UUID in either `primary` or `directProjectId`. Set the other field to null. Orbit displays the text as untrusted reference material. The user supplies instructions and chooses **Send with context** in Orbit. Orbit repeats the reads, checks the approval and account, and consumes the draft once. The plugin cannot send a message.

See [packaged acceptance](plugin-acceptance.md) for the disposable profile procedure.
