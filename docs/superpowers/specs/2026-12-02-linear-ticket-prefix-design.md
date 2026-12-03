# Linear tickets on session titles

Chad, 2026-12-02. Status: agreed in conversation; this records it.

## Intent

When a session creates a Linear ticket, Orbit knows, and every place that session's title shows leads with the
ticket's identifier (`INT-2548`) in a color that says where the ticket stands, so finished tickets read at a glance.
Hover or click shows the ticket's state and description; click a ticket to open it in Linear.

## Decisions (Chad)

- **No connector of Orbit's own.** Orbit reads tickets from the sessions' own tool calls and results. No OAuth, no
  API key, nothing in Settings. ("keeps orbit out of the world of needing connectors")
- **State refresh: observed calls plus a read-only lookup.** Any observed session's Linear call that returns a ticket
  (create, update, get, list) updates that ticket's state. Every 10 minutes, tickets not yet completed or canceled are
  re-read in one housekeeping lookup on Claude with only Linear read tools allowed (the CLI's own connector). Runs
  only while housekeeping has a backend; off means observed calls only.
- **Several tickets: a progress chip.** One ticket shows its identifier; several show `4/9` (done of total) with a
  stacked-ticket mark. Hover lists every ticket with state and description; click opens the same list as a menu whose
  items open each ticket in Linear.

## Look

Colors follow the board's status palette (theme.css `--status-*`), and a shape always backs the color (WCAG 1.4.1):

| Linear state type | Color | Mark |
| --- | --- | --- |
| backlog, unstarted | tertiary foreground | open circle |
| started | `--status-working` | half circle |
| completed | `--status-done` | check circle |
| canceled | tertiary, struck through | x circle |

A multi-ticket chip is done-colored when all are done (or canceled), working-colored when any is started, tertiary
otherwise.

```
[INT-2548] Vale 3P: move migrations to Kysely            (single, in progress: blue)
[⧉ 4/9]    Vale 3P plan and tickets                       (several, some started)
  hover ->  INT-2548  In Progress  Atlas community edition cannot migrate views...
            INT-2549  Done         Nine views in the vale schema...
```

## How

- **Detection** reads each session's own record: Claude transcripts (`tool_use` then `tool_result` by id) and Codex
  rollouts (`function_call` then `function_call_output` by `call_id`). A ticket is created by a session when the tool's
  base name is `save_issue` with no `id` argument, or `create_issue`, and its result parses to an issue with an
  identifier (`[A-Z][A-Z0-9]*-\d+`) and a `linear.app/.../issue/` URL. The MCP server name is not used: claude.ai's
  Linear connector can appear under a UUID server name. Any other result carrying such issues (with status) updates
  their state only.
- **Incremental and durable.** Each record is read forward from a stored byte offset, never re-read; lines are
  JSON-parsed only when they mention `linear.app`. The offset stops before the earliest Linear call still waiting for
  its result. Tickets persist, so a restart or the 2 MB tail windows elsewhere never lose them. The watcher's existing
  scans drive it (record-folder changes, debounced, and each minute), a bounded number of sessions per pass, most
  recently active first, so the first backfill spreads out.
- **Storage:** `linear_tickets` (identifier, title, description, url, status, status type, updated at),
  `session_tickets` (provider, native ref, identifier, created at), `ticket_scans` (provider, native ref, record path,
  scanned-to offset). Keyed by provider session, so Orbit runs and outside sessions are the same.
- **Board rows** carry `tickets` in creation order. Shown wherever a session title shows: board card band, compact
  session rows, pinned row, thread header.

## Non-goals

- Writing to Linear (no back-links on tickets).
- Tickets a session only touched (updated, read) are not attached to it.
- Catching tickets created outside a recognized Linear tool call (a curl, a CLI).

## Left to the builder

Exact chip spacing within the existing title row, menu reuse (`MenuList`), description length kept (clipped to two
lines in the UI), lookup prompt wording and schema.
