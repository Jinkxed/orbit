# Agents tab: plan (TOOL-68)

Design: [2026-12-04-agents-tab-design.md](../specs/2026-12-04-agents-tab-design.md). The contract is already written
and must not change without the lead:

- `src/shared/standing.ts` (records);
- `src/main/standing/types.ts` (`StandingReader`);
- `OrbitBridge.standing` and the `{ kind: 'standing' }` change event in `src/shared/types.ts`;
- `BackgroundJob.kind` gains `'workflow'`.

Six tasks run in parallel in one worktree, each owning its files. The lead wires the readers into `app.ts`, then
runs the full suite, the gate and the ship.

| Task | Ticket | Owns | Delivers |
|---|---|---|---|
| A. Claude desktop scheduled tasks | TOOL-72 | `src/main/outside/sources/claude.ts`, `src/main/outside/sources/types.ts` (AppState), `src/main/standing/claudeDesktop.ts`, their tests | `claudeDesktopStanding(env?)`; scheduled runs that wait on Chad listed and kept on the Board, dropped when they stop |
| B. Claude cloud routines | TOOL-73 | `src/main/tickets/*` (extend the existing pass), a new store module and table, `src/main/standing/claudeCloud.ts`, their tests | RemoteTrigger results kept newest per routine; `claudeCloudStanding(db)` with freshness `as-of` |
| C. Codex automations and Codex Cloud | TOOL-74 | `src/main/standing/codexApp.ts`, `src/main/standing/codexCloud.ts`, their tests | `codexAppStanding(env?)` read-only over `~/.codex/sqlite/codex.db` (plus `codexAppDbFiles(env?)` for the watch); `codexCloudStanding(deps)` fetching on `refresh()` only |
| D. Main wiring | TOOL-75 | `src/main/standing/index.ts`, `src/main/ipc.ts` (standing channels), `src/preload/index.ts`, change broadcasts, `tests/main/ipc.test.ts` | `orbit:standing:list/refresh/open`, problems per failing reader, debounced `standing` broadcasts |
| E. The view | TOOL-75 | `src/renderer/` (views, tabs, App, useOrbit, new `agents/`), the fixture bridge and seed, `scheduleInWords` in `src/shared/standing.ts`, their tests | the Agents tab with Scheduled, In the cloud, Running now; screenshots from the fixture preview |
| F1. Claude workflow jobs | TOOL-76 | `src/main/providers/claude/background.ts`, `jobs.ts`, `src/shared/jobs.ts`, `src/shared/status.ts` if needed, their tests | `workflow` jobs that start on the Workflow launch, show progress, end on the task notification |
| F2. Codex sub-agent jobs | TOOL-76 | `src/main/outside/sources/codex.ts`, `src/main/providers/codex/rollout.ts`, Codex history jobs, their tests | running `thread_spawn` children as `agent` jobs on the parent |

Lead, after all six: wire the readers and watch paths in `app.ts`, then run `pnpm typecheck && node --run test`
green. Then check the view in the fixture preview, run `/simplify` and `/code-review` on the final diff, and ship.
