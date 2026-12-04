# One per-run outbox (TOOL-42) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One persisted outbox per run (and per outside session) owns held messages, Stop's gate and delivery state; one
per-send AbortSignal replaces the four "a Stop happened since this send began" counters.

**Architecture:** `src/main/outbox.ts` holds `Outbox`, a keyed FIFO of entries (`waiting | sending | failed`) backed by
the `outbox` table, plus each key's Stop gate, in-flight send controllers and effort-change chain. The supervisor keeps
the run policy (steer or hold, release when idle, drop on a turn that did not complete) on top of it; sessions.ts keeps
the outside-session policy (send when quiet, joined plain replies, Send again) on top of a second `Outbox` instance.

**Tech Stack:** TypeScript, Electron main, node:sqlite, vitest.

**Spec:** Linear TOOL-42 plus the brief's decisions; TOOL-29 behavior contract in
docs/superpowers/specs/2026-12-03-cross-provider-skills-design.md.

## Global Constraints

- A command never steers into a turn; once anything waits, everything after it waits, FIFO.
- Stop closes the gate (new pushes refused with STOP_UNDER_WAY); when its interrupt settles every unsent entry is recorded
  as user message + delivery.uncertain, in order, after any in-flight entry it caught; a failed Stop reopens the gate.
- Restart (Chad, 2026-12-04, supersedes the brief): held entries are SENT on restart with the same gating. An entry whose
  run or session is gone, whose provider is hidden or missing, or whose attachments are gone is recorded not delivered
  instead (run: user message + delivery.uncertain; outside session: a failed entry with Send again). A restart send that
  fails becomes a failed entry as today.
- Existing ordering tests are the contract; rewrite only tests that pin removed internals. No em dashes.

## Review Focus

- A crash between recording a released entry and removing its row must not send it twice: record and delete in one transaction.
- Restored entries on a run still active after reattach wait for its turn to end; they never steer.
- A Stop that catches a send mid-resume drops that send before what waits behind it (A1 ordering).
- Gemini: a prompt dropped by Stop is now reported (StoppedBeforeSendError) so the run records it as not delivered.
- The voice hold path refuses while a Stop is under way, live process or not.

---

### Task 1: Outbox store and class

**Files:** Create `src/main/store/outbox.ts`, `src/main/outbox.ts`; modify `src/main/store/schema.sql`. Test `tests/main/outbox.test.ts`.

- Table `outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT NOT NULL, message TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL)`.
- `class Outbox { constructor(db, kind: 'run' | 'outside'); list(key); push(key, message, opts?); remove(key, entry); fail(key, entry, error); retry(key); stopping(key); closeGate(key, stop); openGate(key); stopOf(key); sendSignal(key): SendHandle; inOrder(key, change); settled(key); keys() }`.
- Tests: FIFO order; persisted rows reload in a second instance in order; gate refuses push; closing aborts every handle; remove deletes the row.

### Task 2: Supervisor on the outbox

**Files:** Modify `src/main/supervisor.ts`, `src/main/providers/types.ts`. Tests `tests/main/supervisor.test.ts`, `tests/main/restart.test.ts`.

- Delete heldCommands, releasing/Release, stops, stopsBegun, effortChanges, retaking (folded into `away`), HeldStopped re-front logic.
- `ProviderAdapter.start(cfg, msg, signal?)`, `send(runId, msg, signal?)`, `resume(cfg, signal?)`.
- After `reconcileAfterRestart`, restored entries are validated (run, provider shown, attachments exist) and released when idle.
- Tests: restart sends held entries in order once idle; command gating survives restart; gone run, hidden provider and missing attachments record not delivered.

### Task 3: Adapters take the signal

**Files:** `src/main/providers/{claude,codex,gemini}/adapter.ts`, `src/main/providers/fake.ts`; their tests.

- Claude: stopGen/stopMark go; `assertNoStopSince` becomes `signal?.aborted || stopChildren.has(runId)`.
- Codex: `session.stops` goes; deliver/runCommand check the signal.
- Gemini: Stop no longer bumps the generation (failures still drop prepared prompts); a prompt whose signal aborted throws StoppedBeforeSendError; resumeMarks go.

### Task 4: Outside sessions on the outbox

**Files:** `src/main/sessions.ts`, `src/main/app.ts`, `src/main/ipc.ts`. Test `tests/main/sessions.test.ts`.

- HeldReplies becomes a thin sender over `Outbox('outside')`; restored entries go when the session is quiet, a missing attachment or hidden provider makes the first a failed entry.

### Task 5: Gate, live suite, ship

- /simplify, /codex-review, /code-review on `git diff main...HEAD`; full suite; live skills + gemini suites; ship.
