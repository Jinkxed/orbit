# Provider usage, work schedule and agent-to-human hours (TOOL-28)

## Intent

Orbit users run several agents at once across Claude, Codex and Gemini. Two things are invisible today: how close
each provider is to its usage limits (so you know when to switch providers before one runs dry), and how much agent
time your own working hours are buying. This adds both, plus a Providers settings tab that owns which providers
Orbit shows.

## Decisions (Chad, 2026-12-03)

1. The ratio is for the current week to date: agent hours (summed across parallel sessions, counted around the clock)
   divided by your scheduled hours elapsed so far this week. Shown like `Agents 61h · You 24h · 2.5x`.
2. Agent hours count Orbit-driven runs and the outside sessions Orbit observes.
3. Usage lives in the empty bottom-right corner of the content area, every visible provider at once
   (brand icon + percent), with hover detail (current window, weekly window, reset times). The ratio stays in the
   prompt bar.
4. Providers tab: every detected provider shows by default; the user can hide any.
5. Schedule: work days, one start and end time, a timezone. Only the current week matters: no history, trends or
   week-over-week. The week follows the providers' 7-day reset.

## Goals, non-goals, anti-goals

- Goals: glanceable per-provider usage on every main view; an honest weekly agent:human ratio; a Providers tab that
  makes detection visible and overridable.
- Non-goals: trends, history, charts, holidays/time off, per-day schedules, cost estimates, custom binary paths in the
  UI (env overrides stay as they are).
- Anti-goals: a connector or OAuth integration (usage comes from each CLI itself); a probe that pollutes the board or
  the user's Codex app with throwaway sessions; a silent blank when a provider cannot report (say why).

## Data sources (probed against real accounts 2026-12-03)

| Provider | Call | Shape |
|---|---|---|
| Claude | `claude -p /usage --output-format stream-json --verbose --no-session-persistence --setting-sources ""` in a scratch folder, stdin closed, `claudeChildEnv` | assistant message `usage_report.rate_limits`: `limits[]` (`kind` session/weekly_all/weekly_scoped, `group`, `percent`, `resets_at`, `scope`, `severity`, `is_active`) and `extra_usage` (`is_enabled`, `monthly_limit`, `used_credits`, `utilization`, `currency`, minor units). 0 turns, ~5s, no transcript written. `rate_limits` null means the plan reports none. |
| Codex | shared app-server `account/rateLimits/read` (`excludeResetCreditDetails: true`) through the existing adapter connection, plus the `account/rateLimits/updated` notification (sparse: merge into the last read) | `rateLimits.primary` / `secondary`: `usedPercent`, `windowDurationMins`, `resetsAt` (epoch s); `rateLimitsByLimitId`. |
| Gemini | `agy usage --json` in a scratch folder | `command.data.groups[].buckets[]`: `id`, `name`, `window` ("weekly"), `remaining_fraction`, `reset_time` (ISO). |

An account that reports only monthly usage credits returns `limits: []` with `extra_usage` only. That is a real
shape, not an error.

## Design

### Usage service (main)

`src/main/usage/`: one fetcher per provider, each returning a normalized `ProviderUsage`:

```ts
interface UsageWindow { label: string; kind: 'session' | 'weekly' | 'monthly' | 'other'; percentUsed: number; resetsAt: string | null }
interface ProviderUsage {
  provider: Provider
  state: 'ok' | 'unavailable' | 'error'   // unavailable: the plan reports no limits / not signed in; error: the call failed
  reason?: string                          // one plain sentence for unavailable/error
  headline: UsageWindow | null             // what the corner shows
  windows: UsageWindow[]                   // everything, for hover and the Providers tab
  checkedAt: string
}
```

- Headline rule: the weekly window (Claude `weekly_all`, Codex the window with `windowDurationMins` 10080 else
  `secondary`, Gemini the `weekly` bucket); else Claude's monthly credits (`extra_usage.utilization`, label
  "Monthly credits"); else any other window; the session window only when nothing else is reported. Percent is
  always percent **used** (Gemini converts `1 - remaining_fraction`); hover text spells it out ("42% of weekly limit
  used · resets Tue 4:00 PM"). A failed read after a good one keeps the good reading with the failure attached.
- Refresh: at startup, every 5 minutes while Orbit runs, and 30s after the first turn that ends (later ones join that
  read); Codex also applies live notifications. Hidden or not-installed providers are never fetched. One fetch per
  provider at a time. Smoke and `ORBIT_USAGE=0` read none; quitting stops the reads in flight.
- Pushed to the renderer as a `usage` change event; a bridge `usage.get()` returns the last snapshot.
- Fixtures under `tests/fixtures/usage/` follow the shapes of the real calls above, with synthetic ids and figures;
  parsers are pure functions.

### Agent hours (main)

One rule throughout: a turn's time comes only from provider output Orbit saw live, at the time the provider gives.
Output replayed at a relaunch (a kept Claude turn, a Codex reattach, an imported record answer) carries the provider's
completion time when it has one and otherwise never stretches a turn.

- Orbit-driven turns: from the `events` table, `turn.started` paired with the next `turn.completed` or `run.failed` of
  the same run (at the provider's completion time when the end was replayed). A turn with neither ends at its last
  live work event (tool calls, assistant messages, approvals) before the next `turn.started`, or counts to now while
  the run is active. Computed by query, not copied.
- Outside sessions: an `agent_turns` ledger `(provider, native_ref, started_at, ended_at, turn_key)`, filled by a delta
  scan of sessions active in the last 8 days whose activity moved past their read mark (`agent_turn_reads`), through
  the existing history readers (which now give each turn `startedAt`, `lastAt` and the provider's turn id). The
  ledger stores what the record says; a running last turn counts to now only while its session was active in the
  last 30 minutes, else it ends at that last activity. A turn whose prompt fell outside Claude's 2 MB read window is
  left to the earlier scan that saw it. Scan and pruning use the fixed 8-day horizon, never the (moving) week start.
- Orbit's own sessions are read too: an outside turn is left out only where an Orbit-driven `turn.started` of that
  session falls inside it, so work done elsewhere after Orbit hands a session back counts. Fork copies of a turn
  (same provider turn id) count once.
- Gemini outside sessions are not listed by Orbit today, so only Orbit-driven Gemini runs count. Stated in the hover.
- Agent hours = sum of turn durations clipped to the week window. Parallel turns add up by design.

### Week window and human hours (shared, pure)

- Week start: the default agent's weekly reset (its weekly window's `resetsAt` minus 7 days). If that agent has no
  weekly window, Monday 00:00 in the schedule's timezone.
- Schedule setting (`schedule`, JSON): `{ days: number[] (0=Sun..6=Sat), start: "HH:MM", end: "HH:MM", timeZone }`.
  Default Mon to Fri, 09:00 to 17:00, system timezone. Human hours = scheduled minutes between week start and now,
  computed per local day in that timezone (DST-safe via `Intl`).
- Ratio = agent hours / human hours; with zero human hours elapsed the ratio shows `n/a` and agent hours still show.

### UI

- **Usage corner**: a sibling after `.content` inside `<main className={styles.area}>`, absolutely positioned bottom
  right, rendered only when the view is ready and not covered by Settings or setup. One item per visible provider:
  `HostMark` icon + percent, tinted by severity (normal, warning at 75%, critical at 90%). `HoverTooltip` carries
  every window with reset time, or the reason when unavailable. Small but legible (body-sm). Must not collide with the
  centred 800px composer dock; verified by screenshot at narrow and wide widths.
- **Ratio**: in `SessionComposer` (board dock and thread reply), at the right end of the picker row before the
  actions, muted text `2.5x` with hover `Agents 61h · You 24h this week (since Tue 4:00 PM)`.
- **Settings**:
  - New **Providers** tab: per provider a row with brand mark, name, Installed / Not found, a Show switch, and its
    usage windows (or reason). "Check again" reruns detection. Hidden set stored as `providers.hidden` (JSON array).
  - New **Schedule** tab: work days (toggle chips), start and end time, timezone select; the live ratio under it.
- **Hidden providers** are applied once, in a shared helper that maps hidden providers to not available before
  `setupState` / `preferredAgent` / `runnable` see the detection, in both main (`readPreferredAgent`,
  `readSetupState`) and the renderer (`useAgents`). Pickers, setup, default agent, host filter and the usage corner
  follow. Existing sessions of a hidden provider stay on the board.

## Left to the builder

Exact event types that end a turn, component file names, the corner's narrow-width behaviour (verify visually),
and copy wording within the rules above.
