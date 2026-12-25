# Where a plugin feature belongs

A plugin owns a workflow for one service. Orbit owns access to the machine, accounts and sessions.
Start with [the guest contract](plugins.md) and the Linear reference in `orbit-plugins/plugins/linear`.
A new integration that fits the contract ships independently, without a host build.

| Need | Build it in |
| --- | --- |
| A local view reached through a tab and a Home action | A basic plugin with no grants |
| Service reads, issue matching, account preferences, labels or a context proposal | An approved plugin with a declarative read profile |
| A new reusable gesture, projection or contribution | A reviewed host contract change with a guest example |
| Provider execution, background scheduling, approvals or sending a turn | Orbit core. Guests have no worker, arbitrary network or send capability |

## Trace a request

1. **Review and install.** [Settings](../src/renderer/plugins/PluginSettings.tsx) asks the
   [installer](../src/main/plugins/install.ts) to inspect a specific release and confirm it again.
   [Archive validation](../src/main/plugins/archive.ts) binds the manifest to its tag. Key installations by
   repository ID, owner ID and manifest ID. Display names, account logins and URL prefixes confer no trust.
   Keep installation identity separate from [connector approval](../src/main/plugins/repositoryTrust.ts)
   and from the active workspace and user. An update can change any requested access.
   [Official listings](../src/shared/plugins/catalog.ts) match this same three-part identity. Verify those IDs
   against GitHub before adding a listing. The catalog grants no access. [Update checks](../src/main/plugins/updates.ts)
   read up to 90 recent releases per repository, skip drafts and prereleases, and verify candidate archives
   without running them. Use scoped tags. Discovery tries newer versions in descending order and limits new ZIP
   reads per check to three per scoped plugin and three plain tags per repository. The exact URL path remains available.
   The trusted renderer gets [plain text and validated raster media](../src/main/plugins/presentation.ts)
   separately from executable code. Keep the normal release review and confirmation checks for all sources.
2. **Open.** [Surface management](../src/main/plugins/surface.ts) binds the trusted renderer to an activation.
   [Runtime](../src/main/plugins/runtime.ts) uses a fresh sandboxed partition and serves only the generated
   document and verified script. Expose the minimum through [guest preload](../src/preload/plugin.ts).
   Check the sender, frame and activation around asynchronous work. Dispose on replacement and revoke stale access.
3. **Read.** [Projects](../src/main/plugins/projects.ts) checks approval and delegates identity and reads to the
   [connector](../src/main/plugins/connector.ts). [Connection selection](../src/main/plugins/connections.ts)
   binds the provider and verified account to a source. Check the saved revision throughout reference and draft
   replay. Never rediscover a provider during Send. Keep managed server verification in the
   [Claude adapter](../src/main/plugins/claudeSession.ts) and service-specific mappings in the plugin manifest.
   Keep argument validation and response projection in the host.
   Signed approvals always bind the exact [policy inputs](../src/main/plugins/profilePayload.ts).
   Review any change to those inputs before updating the [local policy digest](../src/main/plugins/localPolicy.ts).
   Keep the local policy version only for equivalent access. For changed authority, advance it and retire
   incompatible legacy payloads. Verify restoration and rejection in `repositoryTrust.test.ts`.
   [Cards](../src/main/plugins/cards.ts) explicitly selects fields. Reuse the lazy, shared plugin row reader in
   [app.ts](../src/main/app.ts). Patch named changes and preserve the indexed [record](../src/main/plugins/records.ts)
   updates. The trusted preload decodes [compact order edits](plugin-card-updates.md#order-transport-inside-orbit)
   against its account and revision. Never hand a native row to guest code.
   [View cache](../src/main/plugins/viewCache.ts) returns opaque guest strings only after a verified tab
   connection. Cache writes use the existing activation checks and skip connector and session reads.
   Cache data stays out of reference verification, selector and cursor state, and draft replay.
4. **Act.** Keep links scoped to the source and account. [Home](../src/main/plugins/homeReferences.ts) rechecks
   a clicked reference. [Drafts](../src/main/plugins/drafts.ts) record and replay evidence. Only the trusted composer
   can start a session. Keep the one-time claim inside the run transaction.

## Change the contract

- Describe the smallest reusable addition, what data crosses the boundary, whether it needs consent or a gesture,
  and how older hosts, plugins, disabled views and revoked accounts behave. A breaking change needs a new API
  version and matching guest declarations. Plugin release numbers are independent.
- Update [shared validation](../src/shared/plugins/manifest.ts), host handlers, preload, [portable types](../examples/orbit-projects-v0.0.2.d.ts)
  and [author documentation](plugins.md) together. Coordinate the SDK pin and actual archive check in the
  plugin repository. Keep the host independent of plugin source, credentials and availability.
- Add positive and rejection cases in [manifest tests](../tests/shared/plugins/manifest.test.ts) and
  [host tests](../tests/main/plugins/). Cover stale frames, changed approval or account, malformed replies,
  replay and rollback where relevant. Test Settings and navigation in [renderer tests](../tests/renderer/).
  Count reads or renders when changing refresh behavior. Run the full [Orbit checks](../AGENTS.md#commands).
- Check the built ZIP against its intended tag. Exercise [packaged acceptance](plugin-acceptance.md) for
  installation or isolation changes. That fixture covers Session Shortcut. For connector changes also test the
  affected plugin in an isolated host, including revoked access and changed data at Send. A preview with fake
  reads cannot verify live identity, approval or launch behavior.
