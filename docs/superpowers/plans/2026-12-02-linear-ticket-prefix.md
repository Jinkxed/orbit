# Linear Ticket Prefix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sessions that create Linear tickets show those tickets as a state-colored chip before their title, with a hover/click list of state and description.

**Architecture:** A main-process scanner reads each session's own record (Claude transcript, Codex rollout) forward from a stored byte offset, pairs Linear tool calls with their results, and stores tickets (created-by-session links plus latest known state) in SQLite. A 10-minute housekeeping lookup re-reads open tickets through the CLI's Linear connector, read-only. Board rows and session threads carry `tickets`; the renderer draws a `TicketChip`.

**Tech Stack:** Electron, TypeScript, node:sqlite, React 18, `@section/design-system` (HoverTooltip, Text), lucide-react, vitest.

**Spec:** `docs/superpowers/specs/2026-12-02-linear-ticket-prefix-design.md`

## Global Constraints

- No Orbit-owned Linear auth, API key, or HTTP call. Only session records and housekeeping lookups.
- Lookup tools allowed for the refresh: Linear `get_issue` and `list_issues` only.
- Refresh interval exactly 10 minutes (`TICKET_REFRESH_MS = 600_000`); only tickets whose state type is not `completed` or `canceled`.
- Identifier pattern `^[A-Z][A-Z0-9]*-\d+$`; URL must contain `linear.app/` and `/issue/<identifier>`.
- Creation = base tool name `save_issue` with no `id` argument, or `create_issue`. Base tool name is the segment after the last `__` (Claude `mcp__<server>__save_issue`, server may be a UUID) or the Codex `function_call.name`.
- A ticket belongs to one session: the first session recorded as creating it (a Claude native fork copies the parent's transcript; the copy must not claim it).
- Colors: `--status-working` for started, `--status-done` for completed, `--fg-tertiary` for backlog/unstarted/triage/unknown and canceled (canceled also struck through). Every state also has a lucide mark: `Circle` (unstarted, triage, unknown), `CircleDashed` (backlog), `LoaderCircle` never spinning (started), `CircleCheck` (completed), `CircleX` (canceled). lucide 0.563 has no CircleHalf.
- Multi-ticket chip text `4/9` (done-or-canceled of total) with lucide `Layers` mark.
- House style: no em dashes in code comments or copy.

## Review Focus

1. A `save_issue` call that updates an existing ticket (has `id`) must refresh its state but never attach it to the session. Test in Task 2.
2. Error results, non-JSON text, and results with no Linear URL must resolve the pending call without finds, and never throw. Test in Task 2.
3. A record that shrank or was replaced (size below the stored offset) is read again from 0. Test in Task 4.
4. A forked session whose transcript repeats the parent's creation does not take the ticket. Test in Task 3.
5. Housekeeping off means no refresh call at all; a failed lookup leaves states as they were and is logged. Test in Task 5.

---

### Task 1: Shared ticket types (done by the orchestrator before fan-out)

**Files:**
- Create: `src/shared/tickets.ts`
- Modify: `src/shared/types.ts` (`OutsideRow.tickets?`), `src/shared/thread.ts` (`SessionThread.tickets?`)

**Interfaces:**
- Produces:
```ts
export type TicketStateType = 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled'
export interface LinearTicket {
  id: string            // INT-2548
  title: string
  description: string | null   // clipped to TICKET_DESCRIPTION_MAX
  url: string
  status: string | null        // Linear's state name, "In Progress"
  statusType: TicketStateType | null
  updatedAt: string | null     // ISO, Linear's updatedAt when known
}
export const TICKET_DESCRIPTION_MAX = 600
export const isTicketId: (s: unknown) => s is string
export const ticketDone: (t: LinearTicket) => boolean   // completed or canceled
```
`OutsideRow.tickets?: LinearTicket[]` and `SessionThread.tickets?: LinearTicket[]`, creation order, absent when none.

- [ ] Write the file and fields, `pnpm typecheck` passes, commit.

### Task 2: Record parser

**Files:**
- Create: `src/main/tickets/parse.ts`
- Test: `tests/main/tickets/parse.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces:
```ts
export interface TicketFinds { created: LinearTicket[]; seen: LinearTicket[] }
/** Issues in one tool result's text: a single issue object, {issues: [...]}, {nodes: [...]}, or an array. */
export function issuesFromResult(text: string): LinearTicket[]
export class TicketLineReader {
  constructor(provider: Provider, now?: () => number)
  /** One whole line of the record, starting at byte offset `start`. Never throws. */
  feed(line: string, start: number): void
  finds(): TicketFinds
  /** Where the next read must start: `end`, or the start of the earliest Linear call still waiting for its result
   *  when that call's line timestamp is within PENDING_HOLD_MS (15 min) of now. */
  resumeAt(end: number): number
}
```
Claude lines: assistant `message.content[]` `tool_use {id,name,input}`; user `message.content[]` `tool_result {tool_use_id, content}` where content is a string or `[{type:'text',text}]`. Codex lines: `{type:'response_item', payload:{type:'function_call', name, namespace?, arguments: string, call_id}}` and `{payload:{type:'function_call_output', call_id, output}}` where output is a string or `[{type:'input_text'|'text', text}]`. Calls of interest: base names `save_issue`, `create_issue`, `update_issue`, `get_issue`, `list_issues`. Lines are JSON-parsed only when they contain one of those names, or contain a pending call's id. `issuesFromResult` maps `identifier ?? id` (Linear MCP `save_issue` returns `id: "INT-2548"`), `status`/`state.name`, `statusType`/`state.type`, clips description.

- [ ] **Step 1: failing tests** in `parse.test.ts`, fixtures built from the real shapes (Claude result text `{"id":"INT-2548","uuid":"...","title":"Vale 3P 1/9: ...","description":"...","url":"https://linear.app/sectionai/issue/INT-2548/vale-3p","status":"Backlog","statusType":"backlog","updatedAt":"2026-11-12T16:28:48.598Z"}`):
  - `claude save_issue without id is created` → `finds().created[0]` equals `{id:'INT-2548', status:'Backlog', statusType:'backlog', url: ..., title: 'Vale 3P 1/9: ...'}`.
  - `server name may be a UUID` → `mcp__17421fa5-451f-41a1-b0ce-efcf4b8267ce__save_issue` still creates.
  - `save_issue with id only updates` → `created` empty, `seen` has the ticket with its new status.
  - `list_issues result updates every issue` → `{issues:[a,b]}` gives two `seen`.
  - `codex function_call pairs with its output by call_id` → created from a Codex pair (namespace `mcp__linear`, name `create_issue`, output array of `input_text`).
  - `error and non-JSON results resolve the call` → result `{"error":"invalid_request"}` and `"Could not find"` give no finds and `resumeAt(end) === end`.
  - `a result without a linear.app issue URL is ignored`.
  - `an unanswered call holds the offset` → tool_use at start 100 with a timestamp now, no result: `resumeAt(500) === 100`; with a timestamp 20 min old: `500`.
  - `malformed JSON lines never throw`.
- [ ] **Step 2:** `pnpm vitest run tests/main/tickets/parse.test.ts` fails (module missing).
- [ ] **Step 3:** implement.
- [ ] **Step 4:** tests pass; `pnpm typecheck` passes.
- [ ] **Step 5:** commit `feat(tickets): read Linear tickets from session records`.

### Task 3: Ticket store

**Files:**
- Modify: `src/main/store/schema.sql` (three `CREATE TABLE IF NOT EXISTS`)
- Create: `src/main/store/tickets.ts`
- Test: `tests/main/store/tickets.test.ts`

Tables:
- `linear_tickets(id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, url TEXT NOT NULL, status TEXT, status_type TEXT, updated_at TEXT, observed_at TEXT NOT NULL)`
- `session_tickets(ticket_id TEXT PRIMARY KEY REFERENCES linear_tickets(id), provider TEXT NOT NULL, native_ref TEXT NOT NULL, created_at TEXT NOT NULL)` plus an index on `(provider, native_ref)`. Primary key on the ticket alone: first creator wins.
- `ticket_scans(provider TEXT NOT NULL, native_ref TEXT NOT NULL, path TEXT NOT NULL, scanned_to INTEGER NOT NULL, scanned_at INTEGER NOT NULL, PRIMARY KEY(provider, native_ref))`

**Interfaces:**
- Consumes: Task 1 types; `stmt`, `transaction` from `src/main/store/db.ts`; `sessionRefKey` from `src/main/outside/file.ts`.
- Produces:
```ts
/** Inserts or updates `created` tickets and links each to the session unless another session holds it; `seen`
 *  tickets only update rows already stored (tickets merely read elsewhere are never kept). A newer or equal
 *  Linear updatedAt wins. True when anything changed. */
export function recordTickets(db: DatabaseSync, provider: Provider, nativeRef: string, finds: TicketFinds, at: number): boolean
/** States from the refresh lookup, applied as now (they carry no updatedAt). True when any changed. */
export function applyTicketStates(db: DatabaseSync, states: { id: string; status: string; statusType: TicketStateType }[], at: number): boolean
/** Every session's created tickets, keyed by sessionRefKey(provider, nativeRef), in creation order. */
export function ticketsBySession(db: DatabaseSync): Map<string, LinearTicket[]>
/** Ids of linked tickets not completed or canceled, most recently observed first, at most `limit`. */
export function openTicketIds(db: DatabaseSync, limit: number): string[]
export function getTicketScan(db: DatabaseSync, provider: Provider, nativeRef: string): { path: string; scannedTo: number; scannedAt: number } | null
export function setTicketScan(db: DatabaseSync, provider: Provider, nativeRef: string, path: string, scannedTo: number, at: number): void
/** Sessions whose activity is newer than their last ticket scan (or never scanned), newest first, at most `limit`:
 *  external_sessions not dismissed, and runs with a native_ref. */
export function ticketScanCandidates(db: DatabaseSync, limit: number): { provider: Provider; nativeRef: string }[]
```
- [ ] **Step 1: failing tests**: `created links once, first session wins` (second session recording the same created id gets no link, `ticketsBySession` shows it only under the first); `seen updates a stored ticket without linking, and never stores an unknown one`; `older updatedAt never overwrites newer`; `applyTicketStates changes status and reports change only when different`; `openTicketIds skips completed and canceled and unlinked`; `ticketScanCandidates orders by activity and skips sessions scanned since their last activity`.
- [ ] **Step 2:** run, fail. **Step 3:** implement (check how `db.ts` `migrate` applies schema.sql; new tables need nothing in `ADDED_*_COLUMNS`). **Step 4:** pass + typecheck. **Step 5:** commit `feat(tickets): store tickets and their sessions`.

### Task 4: Scanner, watcher hook, rows and thread

Depends on Tasks 2 and 3.

**Files:**
- Create: `src/main/tickets/scan.ts`
- Modify: `src/main/outside/watcher.ts` (end of `observe`), `src/main/outside/file.ts` (`outsideRows`, `looseRunRows` add `tickets`), `src/main/sessions.ts` (the `SessionThread` it builds gets `tickets`)
- Test: `tests/main/tickets/scan.test.ts`, additions to `tests/main/outside/*` row tests

**Interfaces:**
- Produces:
```ts
export const TICKET_SCANS_PER_PASS = 20
/** Reads new bytes of each candidate session's record (ticketScanCandidates) through its source's recordPath,
 *  streaming lines from the stored offset, feeding TicketLineReader, storing finds and the new offset. A record
 *  smaller than the stored offset, or at a different path, is read from 0. True when any ticket changed. */
export async function scanSessionTickets(db: DatabaseSync, sources: SessionSource[], opts?: { limit?: number; now?: () => number; log?: (m: string) => void }): Promise<boolean>
```
Watcher: after `refreshJobs` in `observe`, `if (await scanSessionTickets(this.db, sources, { log })) this.deps.onChange()` (the board refetches on `outside`). Rows: one `ticketsBySession(db)` per listing, `...(t?.length ? { tickets: t } : {})` keyed by `sessionRefKey(provider, nativeRef)` (runs with no native ref have none).
- [ ] **Step 1: failing tests** with temp record files: `finds a created ticket and stores the offset`; `a second pass reads only appended lines` (spy on bytes read or assert unchanged result with a line that would fail if re-read); `a shrunk record is read from 0`; `forked copy does not take the parent's ticket` (two records with the same creation, parent scanned first); `rows carry tickets in creation order`.
- [ ] **Step 2–4:** fail, implement, pass, `pnpm typecheck && pnpm test`.
- [ ] **Step 5:** commit `feat(tickets): scan session records for tickets and show them on rows`.

### Task 5: Ten-minute state refresh

Depends on Task 3 interfaces (code against them; Task 3 may land in parallel).

**Files:**
- Modify: `src/main/housekeeping/types.ts` (task `'tickets'`, `TicketsOutput`), `prompts.ts` (prompt, schema, `validate`), `claude.ts` (`'tickets'` loads connectors like `'lookup'` but allows only the Linear family's `get_issue` and `list_issues`), `index.ts` (Codex router sends `'tickets'` to Claude)
- Create: `src/main/tickets/refresh.ts`
- Modify: `src/main/index.ts` (start it; broadcast `{ kind: 'outside' }` on change; stop at quit)
- Test: `tests/main/tickets/refresh.test.ts`, additions to `tests/main/housekeeping/*` for args and validate

**Interfaces:**
```ts
export interface TicketsOutput { tickets: { id: string; status: string; statusType: TicketStateType }[] }
export const TICKET_REFRESH_MS = 600_000
export const TICKETS_PER_REFRESH = 50
export class TicketRefresher {
  constructor(db: DatabaseSync, housekeeper: () => Housekeeper | null, onChange: () => void, deps?: { setInterval?, clearInterval?, now?, log? })
  start(): void      // first refresh after one interval, then every TICKET_REFRESH_MS
  refreshNow(): Promise<boolean>   // single-flight; no ids or no housekeeper: no call, false
  stop(): void
}
```
Prompt input: the ids, one per line; prompt asks for each id's current workflow state name and type via Linear read tools, ids it cannot find left out. Results for ids not asked are dropped; statusType outside `TicketStateType` dropped.
- [ ] **Step 1: failing tests**: `no housekeeper, no call`; `no open tickets, no call`; `applies returned states and calls onChange once`; `drops ids it did not ask about`; `a rejected lookup logs and changes nothing`; `claude args for tickets allow only Linear get_issue and list_issues`; `validate rejects a bad statusType`.
- [ ] **Step 2–4:** fail, implement, pass, typecheck.
- [ ] **Step 5:** commit `feat(tickets): refresh open ticket states every ten minutes`.

### Task 6: TicketChip in every title

Depends on Task 1 only (renders `row.tickets`).

**Files:**
- Create: `src/renderer/board/TicketChip.tsx`, `src/renderer/board/TicketChip.module.css`
- Modify: `src/renderer/board/SessionCard.tsx` (card band before the title, outside the open button so buttons never nest; compact side-session rows), `src/renderer/tabs/pinnedTabs.ts` + `PinnedRow.tsx` (session tabs), `src/renderer/thread/ThreadView.tsx` (header beside `data.title`)
- Test: `tests/renderer/TicketChip.test.tsx`, additions to the card and thread tests

**Interfaces:**
```tsx
export function TicketChip({ tickets, openExternal }: { tickets: LinearTicket[]; openExternal(url: string): void }): JSX.Element | null
export function ticketLook(t: Pick<LinearTicket, 'statusType'>): { Icon: LucideIcon; color: string; struck: boolean; label: string }
```
One ticket: mark + id. Several: `Layers` + `done/total`, aggregate color per spec. Hover (HoverTooltip, `hoverDelayMs` 300): list of rows `id · status · description` (description two-line clamp). Click: toggles a menu (`useDropdown` + `MenuList`, the pattern in `SessionCard`'s add-to-goal) with one item per ticket, label `INT-2548  In Progress  title`, selecting calls `openExternal(url)` (bridge `orbit:openExternal`). Accessible name: `Linear ticket INT-2548, In Progress` or `9 Linear tickets, 4 done`. Empty or absent tickets: renders nothing.
- [ ] **Step 1: failing tests**: `single ticket shows its id with started color`; `canceled is struck through`; `several show done/total and the aggregate color` (all done → done color; one started → working color); `hover lists each ticket's status and description`; `click opens a menu and choosing a ticket opens its url`; `no tickets renders nothing`; card test `chip sits before the title and clicking it does not open the thread`.
- [ ] **Step 2–4:** fail, implement, pass, typecheck.
- [ ] **Step 5:** verify in the running app (`pnpm dev`) with a seeded ticket and screenshot the card, the hover, and the thread header.
- [ ] **Step 6:** commit `feat(tickets): ticket chip before session titles`.
