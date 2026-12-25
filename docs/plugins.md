# Orbit plugin API 0.0.2 (experimental)

The API is experimental until 1.0. Permissions and methods may change between versions. Set `"orbitApi": "0.0.2"` in your manifest and test against the matching host before publishing. Rebuild plugins that previously targeted `^1.0.0` and review their permissions again.

A plugin ships a local JavaScript view. Orbit supplies a tab, one action in each Home session’s three-dot menu, and the user controls for installation and removal. A fresh profile loads no plugins.

[Install and manage a plugin](using-orbit.md#manage-plugins) · [Choose a host or guest change](plugin-architecture.md)

## Build a view

Start with [Session Shortcut](../examples/session-shortcut/README.md). Its two example releases exercise updates using the same API. The plugin's own `version` matches the version in its GitHub release tag. The independent `orbitApi` range must accept `0.0.2`.

Copy the [sample manifest](../examples/session-shortcut/manifest.json). Use exactly one tab and one
`home.sessionActions` entry, with distinct IDs. IDs start with a lowercase letter and use lowercase letters,
digits and single internal hyphens (64 characters maximum). Names and labels are trimmed and at most 80
characters. Extra manifest or contribution fields fail validation. The host serves just the selected JS file
and its own HTML. Inline styles and dependencies in the bundle.

Publish a stable GitHub release with one `orbit-plugin.zip` asset. Put `manifest.json` at the root of the ZIP and the JavaScript bundle at the manifest's `view` path. The archive limit is 4 MiB, the manifest limit is 16 KiB, and the script limit is 2 MiB.

Plugin source files can live anywhere in the repository. To publish several plugins from one repository, use a separate release for each plugin and version. Name each tag `<manifest-id>-v<version>`, for example `session-shortcut-v1.0.0` and `notes-v1.0.0`. Each release carries its own `orbit-plugin.zip`. Orbit checks both the ID and version against the manifest. Plain tags such as `v1.0.0` and `1.0.0` also work.

Before publishing, run this in a matching Orbit checkout with dependencies installed, using the actual tag.

```sh
node --run plugin:check -- examples/session-shortcut/dist/1.0.0/orbit-plugin.zip session-shortcut-v1.0.0
```

The offline check runs the installer's ZIP, manifest, API, connector schema and tag checks without executing
the script. It also enforces 64 entries and 8 MiB expanded. GitHub identity, digest, approval, tool availability
and runtime behavior need separate checks. See [packaged acceptance](plugin-acceptance.md).

In **Settings → Plugins**, choose **Add from GitHub** and paste the exact release URL, for example `https://github.com/example/shortcut/releases/tag/v1.0.0`. Review the publisher, repository, contributions and any permissions before installing. Private releases can use the signed-in GitHub CLI. Orbit verifies the release identity and digest again at confirmation. Orbit tracks each plugin by GitHub repository, owner and manifest ID. Each has its own approval, saved data and rollback version. For updates, use **Update available** or supply a newer release URL for the same identity. Prefer scoped tags so Orbit can identify each plugin from the release list before checking the ZIP.

### Describe your plugin in Settings

Include an optional root `orbit-details.json` alongside the manifest. For example, a shortcut plugin could ship this file.

```json
{
  "summary": "Keep a shortcut to a conversation beside your work.",
  "description": "Open a shortcut on Home. Return to the same conversation from the Shortcut tab.",
  "preview": "preview.png"
}
```

Use UTF-8 JSON up to 32 KiB. Include both text fields. Keep the summary on one line within 140 characters
and the description within 2,000. Use plain text and paragraph breaks. Avoid angle brackets and control
characters. Omit `preview` for a text-only listing. Older archives use the tab and Home action as a summary.

When present, the preview must be a root `preview.png` (static) or `preview.gif` up to 2 MiB, 2,048 pixels per
side and 2,097,152 pixels overall. GIFs can have up to 60 frames and 16,777,216 total canvas pixels.
Use synthetic data, strip extra metadata and run the ZIP check above. Invalid details or a missing or
invalid named preview fail verification. Orbit displays the local image on demand. GIFs play when opened.
The listing cannot request privileges, supply remote media or mark a plugin official.

## View boundary

Register a callback with `window.orbitPlugin.views.onOpen`. A tab receives `{ kind: 'tab', theme }`. A Home action receives `{ kind: 'action', theme, token }`. Orbit owns the control that redeems the short-lived return token. The view runs in a sandboxed, isolated Electron session, with no Node.js integration, native Orbit bridge, direct network requests or background process.

## Optional access to session cards and connector reads

Omit both `grants` and `connector` for a basic view. The experimental API also supports a single opt-in permission set. List all three grants in order.

| Grant | Access |
| --- | --- |
| `sessions.cardData` | Projected session families, including titles, activity, commands, folders, costs and displayed ticket information |
| `sessions.interactive` | Save account-scoped links and preferences, publish labels, open sessions and propose context for a new session |
| `connectors.read:provider-reads` | Approved reads through Codex or a managed Claude.ai connector with a verified workspace and user |

Review the [profile schema](../src/shared/plugins/connector.ts) and [synthetic profile](../tests/main/plugins/sampleConnector.ts). The manifest specifies the connector name, HTTPS origin, resource path, workspace and self probes, item lookup and read operations. Orbit prefixes operation names with the connector name. Every tool must advertise read-only, non-destructive access on the same connection.

Each operation declares exact argument variants. A variant supplies literal values or constrained selectors and a list of permitted response fields. Dotted paths select nested leaves. The optional `self` list filters membership to the verified user. A `remember` field can supply an `observed` selector for a subsequent read. Paged operations specify a row property. Orbit exchanges provider cursors for single-use tokens bound to that query.

For a Claude Code connection, add a `claude` identity definition with the exact managed HTTPS endpoint, a fixed read-only tool and arguments, and the paths to the user and workspace. Each non-identity variant then needs a `claude` mapping with a tool, argument template and result array path (`rows`). Use `$self` for the verified user and `$selector` for a declared selector named `selector`. Optional `map` aliases fields before projection. Set `newestFirst` to a timestamp field to sort an embedded array before limiting results. Use `pageSize` for offset-based lists with a total count or an explicit `page.hasMore` flag and `excludeArchived` for rows with an explicit `archivedAt`. The guest gets neither raw responses nor a way to name a server. Local servers are ineligible.

For the reviewed Linear profile, Orbit can use the same declared reads on Codex when the entire legacy tool set is absent. It checks the complete profile, the read-only catalog and one connection before choosing a mapping. Partial catalogs and refusals never trigger a mapping switch. The plugin still needs normal approval, and the provider stays Codex.

On first use Orbit checks the supported providers. It uses the only verified account automatically, preferring Codex when both report the same identity. Different accounts require a choice in Orbit. Later opens start with the saved provider. Changing accounts requires confirmation. A denial stops discovery. Show setup steps and retry for an unavailable connection, let the user retry after cancellation and discard stale data on denial.

API `0.0.2` replaces the previous connector grant. Update Orbit first, then update the plugin under **Settings → Plugins**, review access and enable it. Orbit keeps incompatible connector installations disabled so the user can update or remove them. Saved pins and links remain scoped to the workspace and user.

An available update leaves the installed plugin running. Confirm an update with unchanged access once.
When new access is needed, **Trust and update** approves the reviewed release in the same step.
You can also update without granting access. Updates preserve disabled and revoked states.
If Keychain is locked, unlock it and choose **Try again** to recover the existing approval.

Approval binds the source, grants and profile to Orbit's policy. Local approval also binds the decision to this Mac and Orbit data directory. A changed profile needs fresh approval. Disabling a plugin closes its view. Removal offers a choice about retaining saved plugin data and leaves conversations intact.

### Independent signed approvals

For signed approval, keep the pinned Ed25519 public key in `connector-trust/reviewer.pem` under the Orbit data directory. Each reviewed payload has its own `connector-trust/<digest>.sig`. The digest is the lowercase SHA-256 hex of the exact UTF-8 payload passed to the signer, including Orbit’s policy, the source key, grants and connector profile. Store the raw 64-byte signature in that file. Replacing a shared `profile.sig` is no longer supported. Removing one signature withdraws that approval without changing sibling approvals.

## Working with an approved view

Use `window.orbitPlugin.projects.call(method, input)`. The [portable declarations](../examples/orbit-projects-v0.0.2.d.ts)
type requests and describe the minimum reply shapes. Replies are `unknown` until validated. Treat session
references as opaque and keep every cache scoped to the active source, workspace and user. Never log card data.
For an end-to-end example, open the public `orbit-plugins` repository under the same GitHub owner as Orbit.
In `plugins/linear/src/orbit/`, see `reader.ts` for bounded reads, `records.ts` for serialized saves,
`labels.ts` for Home and `launch.ts` for draft collection. The plugin README covers preview and verification.

| Call | Request and result |
| --- | --- |
| `connect` | No input. Returns `provider` (`codex` or `claude`), identity, sessions, record revision, book, optional preferences and anchor, and capabilities. A tab with `view.cache` receives `viewCache`. A Home action supplies `sessionRef`. A return from a session can supply a one-use `returnKey`. |
| `changeConnection` | No input. Call from a user gesture in the tab when `connections.change` is advertised. Orbit owns the chooser. Results are `unchanged`, `unavailable` or `changed`. A change replaces the view. |
| `cache` | With `view.cache`, pass `{ key, value }` to upsert a serialized string or delete the key with `null`. Returns `true` for an accepted write or delete and `false` for an invalid or oversized entry. |
| `waitCards` | With `sessions.changes`, leave one call pending while visible. It resolves to `true` on a board change, a placement deadline or a periodic account check. An installation with records from multiple accounts wakes on a fixed schedule so activity times stay private. No session data is returned. |
| `cardChanges` | With `sessions.changes`, pass `{ revision }` from the last update. Replace the families in `changed` by root. If `order` is present it is the complete ordered list of surviving roots. On `reset`, replace the entire snapshot. Check identity on every reply. Orbit expands compact order edits before this reply. |
| `snapshot` | No input. Returns the current session families with their own revision. Use a family’s `root` for links and labels. Members include individual refs. |
| `read` | `{ operation, args }` with the unprefixed operation name. Returns only projected fields. Continue a page by adding its one-use token to `args.cursor` on the same query. |
| `save` | `{ revision, book: { entries }, preferences?, anchor? }` returns the new numeric record revision. See the rules below. |
| `labels` | `{ labels: [{ ref, text, reference? }] }` replaces the tab’s publication or just the originating Home card for an action. An empty array clears that scope. `window.orbitPlugin.extensions.setLabels(labels)` is shorthand. |
| `open` | `{ ref, returnKey? }` opens a known conversation. A family root follows its current open target. Keep the return key within 256 characters. |
| `external` | `{ url }` opens a destination verified by a read in this activation. |
| `close` | No input. Returns from a Home action only. |
| `beginContext` | No input. Starts a fresh collection of reads for a draft. |
| `contextRead` | Same shape as `read`, with separate evidence and cursors for this draft. |
| `compose` | `{ title, context, primary, directProjectId }` opens Orbit’s review. Only the user can send. |

A trusted click or keydown grants **one** of `open`, `external`, `close` or `beginContext` within 15 seconds.
Call it promptly. A second action requires another gesture. Dispose subscriptions on close and discard late
replies. Bound concurrency below the host ceiling of 16 in-flight calls and leave room for user actions.

### Reuse tab data

The optional card subscription uses the same approved card fields as the initial snapshot.
Start with `connect`, wait for a wake, fetch one update and rearm the wait. While hidden, ignore
late responses. On return, request changes with the last applied revision before waiting again.
A full snapshot remains available for older hosts. Navigation and Send still verify the live
target independently. See the [project scope and acceptance criteria](plugin-card-updates.md).

After a verified tab connection, look for `view.cache` before using the optional `viewCache` dictionary or
calling `cache`. Older hosts and Home actions omit the capability. The existing Projects grants cover it.
Use keys of 1–128 ASCII characters, starting with a letter or digit and continuing with letters, digits,
colons, underscores or hyphens. Orbit reserves prototype property names. Examples include `catalog` and
`project:<uuid>`.

The host keeps up to 256 entries and 8 MiB of UTF-8 key and value bytes in memory across all plugins, evicting
the oldest writes as needed. An entry expires 15 minutes after its last write. Reads leave its expiry and
eviction order alone. Treat every cached entry as optional and validate it before rendering.

Entries are scoped to the plugin source, approval and connection revisions, provider, workspace, user and
workspace slug. Revocation, connection changes, disable, removal and updates discard the affected cache.
Writes use no provider reads or gestures. Use a fresh connector read for evidence, trusted URLs and cursors.

### Save links and preferences

Start from the complete book returned by `connect`. Serialize writes using the last successful record revision,
independent of the snapshot revision. Preserve existing entries and pass any preferences and anchor you want to
keep. Key changes by family root. Each changed [entry](../examples/orbit-projects-v0.0.2.d.ts) needs its own
increasing nonnegative integer revision, finite order and related UUID list. At most one of `primary` and
`directProjectId` can hold a UUID. Use a manual entry with both null to unlink. Never demote a manual choice.
Use `launch` only to represent a matching host launch origin. Keep the serialized payload within 4 MiB.

A `conflict` can indicate a stale revision, missing prior entry or invalid edit. Inspect the edit and reconcile
with a fresh connection before saving again. On `missing`, refresh the affected item. On loss of access,
clear account data from the view and reopen it after access is restored. After a failed continuation, restart
the query from page one. The token was consumed before the provider read and reusing it can revoke access. Never automatically repeat an action whose outcome is unknown.

### Publish a Home link

Use nonempty, already trimmed text up to 80 characters without angle brackets or control characters. For a clickable label, look for
`home.sessionReferences` in capabilities. Project `uuid`, `id` (display key) and `url` from the same row.
The workspace probe must yield a usable slug. The URL must match the HTTPS origin and
`/<workspace-slug>/<profile.path>/<key>` with optional trailing path segments, without credentials, query or
fragment. Pass `reference: { key, url }` with optional matching `status` and boolean `collapseLeadingKey`.
Fall back to plain text when evidence is unavailable. Labels expire after five minutes. Orbit rechecks clickable
destinations on Home. Publish changes while visible and stop refresh work when the view closes.

### Prepare a draft

From a gesture, call `beginContext`, then repeat every prerequisite with `contextRead`, including reads
that establish observed selectors or page cursors. A list row alone cannot establish the target. Request the
individual item or project so one response contains its UUID in **top-level** `uuid`. Finish within 90 seconds
and 256 reads. For an item, pass that UUID as `primary` and set `directProjectId` to null. Reverse those fields
for a project. Supply a nonblank title (512 characters maximum) and reference text in `context` (32,000 maximum).

Orbit displays the proposal as untrusted reference material. The user supplies instructions and chooses
**Send with context**. The draft expires after five minutes. Orbit rechecks approval and identity, repeats the
reads in order and checks their results before committing a single launch. If evidence changes, start a new
review. See [draft validation](../src/main/plugins/drafts.ts) and [replay tests](../tests/main/plugins/projects.test.ts).
