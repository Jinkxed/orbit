# Where to change Orbit

Orbit runs the desktop UI in the renderer. The preload exposes a fixed set of operations. The main process owns the database, provider processes, permissions and scheduling. Keep shared contracts and calculations usable without Electron.

## Trace a feature through the app

Try **Run a shift** in ⌘K. Then search for **Shifts & schedule**.

1. [The catalog](../src/shared/capabilities.ts) defines `shifts`, the workflow. [Mac features](../src/shared/desktopCapabilities.ts) include `shift-schedule`, its setup. Stable IDs distinguish a task from the place to configure it. Keep synonyms and related IDs with the definition. Advance the revision when its meaning changes.
2. [Search](../src/renderer/search/Search.tsx) and the [provider finder](../src/renderer/settings/FeatureFinder.tsx) use the same matcher. [Feature targets](../src/renderer/search/featureTargets.ts) map the workflow to the queue and its setup to [Settings](../src/renderer/settings/SettingsPage.tsx). [App](../src/renderer/App.tsx) handles navigation and focus. Selecting a result does no work on the queue.
3. [Shifts](../src/renderer/shifts/Shifts.tsx) renders the controls. Trace an explicit action through the [window contract](../src/shared/bridge.ts), [preload](../src/preload/index.ts) and [window handlers](../src/main/ipc.ts). Check the sender and readiness at the boundary. Revalidate the current state and permissions when executing an action.
4. A session can also look up the task. [Session discovery](../src/main/sessionTools/capabilities.ts) combines reviewed text with evidence from the caller. Keep missing evidence unverified. A new callable tool needs a schema and exposure rule in [MCP](../src/main/sessionTools/mcp.ts) and a handler in [the binding](../src/main/sessionTools/bind.ts). Review provider permissions separately.
5. Test ranking, navigation and focus in [SearchCapabilities](../tests/renderer/SearchCapabilities.test.tsx) and [App](../tests/renderer/App.test.tsx). Cover successful and unavailable lookups, including read counts, in [session discovery tests](../tests/main/sessionTools/capabilities.test.ts).

## Find the owner

| Change | Start here |
| --- | --- |
| Startup or shutdown | [App wiring](../src/main/app.ts) creates [session dependencies](../src/main/sessionRuntime.ts), the [managed scheduler](../src/main/agents/runtime.ts) and [shared completion operations](../src/main/sessionCompletion.ts). Keep recovery in the [supervisor](../src/main/supervisor.ts). |
| Agent or mobile operations | Compose [agent](../src/shared/agentBridge.ts) and [mobile](../src/shared/mobileBridge.ts) contracts in the window bridge. Keep the [iPhone app and widget](../native/ios/) separate from [staging and test hosts](../tests/main/mobile/README.md). |
| Home or Agents | The [main projection](../src/main/boardProjection.ts) serves background consumers. [Window state](../src/renderer/state/useOrbit.ts) applies named changes to the [renderer projection](../src/renderer/board/boardProjection.ts). Check [incremental results](../tests/renderer/boardProjection.test.ts) against a full calculation and [count renders and reads](../tests/renderer/quietUpdates.test.tsx). |
| Conversation or navigation | [Snapshots](../src/renderer/thread/useThreadSnapshot.ts) own reads and subscriptions. [History](../src/renderer/thread/useThreadHistory.ts) loads older messages. [Scroll](../src/renderer/thread/useThreadScroll.ts) restores position. [Visit history](../src/renderer/state/history.ts) tracks explicit navigation separately from session identity changes. |
| Storage or history | Use [SQLite primitives](../src/main/store/sqlite.ts) inside the store. [Database startup](../src/main/store/db.ts) owns migrations. Share [byte reads](../src/main/byteLines.ts) across providers. The [import test](../tests/main/runtimeCycles.test.ts) checks static runtime dependencies after type erasure. |
| Provider or integration | Keep live provider checks in the [adapters](../src/main/providers/) and comparisons in [provider features](../src/shared/providerFeatures.ts). Use [connector evidence](../src/main/sessionTools/connectorDiscovery.ts) only for the requesting session. Consult the [plugin guide](plugins.md) for service-specific features. |

See [the change lifecycle and performance rules](../AGENTS.md) before building and shipping.

## Orbit addresses

[Orbit links](../src/shared/orbitLinks.ts) identify sessions by `orbit://session/<provider>/<nativeRef>` and other objects by `orbit://<kind>/<id>`. Use a stable, opaque ID for a task, site, agent, group, meeting, project, shift or reminder. IDs are case-sensitive and contain 1–128 ASCII letters, digits, underscores or hyphens. Keep the ID through renames and moves. Map provider keys containing URLs or paths to local IDs before linking. Never put a Site URL, title or credentials in an address.

Use `orbitUrl` and `parseOrbitTarget` for typed addresses. Keep session-only operations on `parseOrbitUrl`. Recognizing an address grants no access and runs no action. [Desktop routing](../src/main/deepLink.ts) resolves sessions in main. Other supported URLs are passed to the [local directory](../src/renderer/links/directory.ts) and navigate to an exact item. Project routes stay disabled until a resolver can check access. Never fall back to a title match. See [linked work](linked-work.md) and [Plan](plan.md).
