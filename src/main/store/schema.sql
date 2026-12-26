-- A session Orbit tracks as its own: started from the board's composer, or an outside session replied to in Orbit.
-- instruction is the first message it was started with. done_at is when Chad marked it done (epoch ms).
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  instruction TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  fast INTEGER NOT NULL DEFAULT 0,
  fast_known INTEGER NOT NULL DEFAULT 0,
  permission_profile TEXT,
  folder TEXT,
  native_ref TEXT,
  origin TEXT NOT NULL DEFAULT 'orbit',
  -- This run began with an Orbit Managed check, even if its agent or schedule is later removed.
  started_by_managed_agent INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  has_output INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  generated_title TEXT,
  recovery_checked_at INTEGER,
  started_at INTEGER,
  last_event_at INTEGER,
  ended_at INTEGER,
  output_seen_at INTEGER,
  -- Tasks' mark: JSON {key, endedAt} of the newest completed turn queued (or seen); key null when none had
  -- completed yet. Null until the run is first seen. Only completed turns after it are queued (todo_inputs).
  followups_through TEXT,
  -- Only the current managed turn. Manual Done or reopen takes ownership of the mark.
  managed_result TEXT,
  managed_personal INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER,
  -- A mobile confirmation expires on a mark, reopen or status change, even if the run returns to idle.
  done_revision INTEGER NOT NULL DEFAULT 0,
  -- The session a run was started under from Orbit's thread view, as provider:native_ref (the shape of
  -- external_sessions.parent_ref); null for a session of its own.
  parent_ref TEXT,
  -- An agent launched this child through the session tools. A user can also start a child with a parent_ref.
  agent_started INTEGER NOT NULL DEFAULT 0,
  -- When housekeeping judged the run's latest completed turn to end on a question or choice written as text (ms; no
  -- question card records it); null when not, and once any later turn ends (RUN_WAITS_ON_YOU_SQL).
  waits_on_you_at INTEGER,
  -- A kept Claude run's turn state (JSON: gen, busy, heldText, dropping, speedNotice), written whenever it changes, with
  -- the events of the line that changed it. Null for other runs.
  keeper_state TEXT,
  -- Each keeper generation's last stdout line handled (JSON: gen to line number), written with that line's events, so a
  -- reattach handles each kept line once. Null for other runs.
  keeper_lines TEXT,
  -- When Chad's Stop began, while it is still under way (a Claude run waits for the turn that cancels its loops); null
  -- otherwise, and cleared at launch: no Stop outlives the Orbit that began it.
  stopping_at INTEGER,
  -- What the run's last Stop said it fell short of (the run's error it set), when it left something running it could
  -- not stop (a Codex goal whose pause was refused): Stop stays offered until a Stop confirms it, and a retry replaces
  -- or clears that error and no other. Empty when it said nothing; null when no Stop is unfinished.
  stop_shortfall TEXT,
  -- The session's extra folders beyond its main one: a JSON list of absolute paths ('[]' for none, as Orbit decided);
  -- null for a filed outside session no one has set any on.
  extra_folders TEXT
);

CREATE TABLE IF NOT EXISTS events (
  run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);
-- A confirmed unsent reply owns its retry even if the composer sends another message.
-- Only unresolved handoffs are retained, and their text and files stay in the event log.
CREATE TABLE IF NOT EXISTS saved_replies (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  message_seq INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq),
  UNIQUE (run_id, message_seq),
  FOREIGN KEY (run_id, seq) REFERENCES events(run_id, seq) ON DELETE CASCADE,
  FOREIGN KEY (run_id, message_seq) REFERENCES events(run_id, seq) ON DELETE CASCADE
);
-- A run's events of given types (its thread's notices, its last turn's end) without reading the rest of the run's.
CREATE INDEX IF NOT EXISTS idx_events_run_type ON events(run_id, type, seq);
-- Sparse prompt lookups must seek past assistant messages without reading their payloads.
CREATE INDEX IF NOT EXISTS idx_events_user ON events(run_id, seq)
WHERE type = 'message' AND json_extract(payload, '$.role') = 'user';
-- A run's turn starts by the time the work began, including starts replayed after a reporting week ended (startAt).
DROP INDEX IF EXISTS idx_events_turn_started;
CREATE INDEX IF NOT EXISTS idx_events_turn_work_start ON events(
  run_id, coalesce(CAST(unixepoch(json_extract(payload, '$.startedAt'), 'subsec') * 1000 AS INTEGER), at)
) WHERE type = 'turn.started';

CREATE TABLE IF NOT EXISTS pending_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  provider_request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  prompt TEXT,
  state TEXT NOT NULL,
  answer TEXT,
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  UNIQUE (run_id, provider_request_id)
);

-- Each card checks for an open question and the oldest open approval. Rowid settles ties in creation time.
CREATE INDEX IF NOT EXISTS idx_pending_open ON pending_requests(run_id, kind, created_at) WHERE state = 'open';

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Local execution authorization and its delivery claim stay outside the settings bridge and portable drafts.
CREATE TABLE IF NOT EXISTS managed_runs (
  agent_id TEXT PRIMARY KEY,
  binding TEXT NOT NULL CHECK (json_valid(binding))
);
CREATE INDEX IF NOT EXISTS idx_managed_runs_session ON managed_runs(json_extract(binding, '$.runId'));

-- Recent local attempts only. message_seq is set at dispatch and cleared when the associated turn settles.
CREATE TABLE IF NOT EXISTS managed_attempts (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES managed_runs(agent_id) ON DELETE CASCADE,
  folder TEXT NOT NULL,
  folder_id TEXT,
  at INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  outcome TEXT NOT NULL,
  run_id TEXT,
  message_seq INTEGER,
  after_seq INTEGER,
  failure TEXT,
  provider TEXT,
  model TEXT
);
CREATE INDEX IF NOT EXISTS idx_managed_attempts_agent ON managed_attempts(agent_id);
CREATE INDEX IF NOT EXISTS idx_managed_attempts_cost ON managed_attempts(run_id) WHERE after_seq = 1 AND outcome = 'completed';
CREATE INDEX IF NOT EXISTS idx_managed_attempts_pending ON managed_attempts(run_id) WHERE message_seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_managed_attempts_session ON managed_attempts(run_id) WHERE after_seq IS NOT NULL;

-- Investigation follow-ups always require composer review. Only a failed binding in Scratch
-- gets a repair target. Its version expires on reconfiguration, independently of history retention.
CREATE TABLE IF NOT EXISTS managed_investigations (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  token TEXT,
  scratch_id TEXT,
  project_id TEXT
);

CREATE TABLE IF NOT EXISTS for_you_session (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  -- Set when the session was retired (rotation, or it could not be resumed or started); the newest unretired row is current.
  retired_at INTEGER,
  -- Set once a retired session has left its provider's app list (Codex: archived); until then each launch retries.
  -- A provider with no such list (Claude) never sets it, and its rows are passed over.
  archived_at INTEGER,
  -- The Tasks prompt version (a hash of its system prompt) this session was started with; a session on another is rotated.
  prompt_version TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_native_ref ON runs(provider, native_ref);

-- Sessions started outside Orbit (the Claude desktop app or terminal, the Codex app or CLI), noticed by the outside
-- watcher. Listing only ever adds or refreshes rows; a session is filed (state filed, run_id set) only through
-- Chad's action, and a dismissed one stays dismissed. Times are epoch ms.
CREATE TABLE IF NOT EXISTS external_sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  folder TEXT,
  title TEXT,
  first_message TEXT NOT NULL,
  last_activity_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'filed', 'dismissed')),
  run_id TEXT REFERENCES runs(id),
  -- Where it was started: 'claude' (the desktop app), 'codex_app' or 'terminal' (a CLI); null for a row listed before
  -- this was stored (read as the provider's app).
  started_in TEXT,
  -- Once filed, what the watcher last read of the provider's record: the last turn's status, the newest write
  -- (epoch ms), and the end time (epoch ms) of the newest completed turn imported into the run.
  last_turn TEXT,
  record_activity_at INTEGER,
  imported_through INTEGER,
  -- When Chad continued it in Orbit (epoch ms): from then Orbit drives the run and the watcher leaves it alone.
  driven_at INTEGER,
  -- The record's signature at the last observation: 'listed:' and the listed activity (Claude: the transcript's mtime;
  -- Codex: the thread's updatedAt as thread/list gives it) when its provider was listed that scan, else null. A record
  -- whose listed activity still matches is not read again.
  record_sig TEXT,
  -- When the session started (epoch ms), as the listing or its record found it (the earliest known); null when
  -- unknown. The filed run's started_at stays its filing time so runs keep their order.
  session_started_at INTEGER,
  -- Claude desktop's own id for the session (local_…), for opening it there; null for other sessions.
  desktop_session_id TEXT,
  -- 1 while its record's last turn waits on a question the agent asked Chad.
  awaiting_user INTEGER,
  -- 1 while Claude desktop says it waits on Chad since the app quit.
  desktop_awaiting INTEGER,
  -- 1 when housekeeping judged its last completed turn to end on a question or choice written as text, so it waits on
  -- Chad; 0 when judged otherwise. waiting_judged_at is the record_activity_at that judgment was for: a newer record
  -- is judged again, and until then waits_on_you only counts while record_activity_at still equals it.
  waits_on_you INTEGER,
  waiting_judged_at INTEGER,
  -- Codex reports whole seconds. Its observed turn id distinguishes turns completed in the same second.
  waiting_turn_id TEXT,
  -- Background jobs (shells, subagents) its record showed started and not yet ended when last read, as JSON (a
  -- BackgroundJob list); null: none. The count is its length. (Databases from before keep an unused background_jobs.)
  background_job_list TEXT,
  hours_job_at INTEGER, -- Latest job activity used by the hours scan's horizon index.
  -- While its record's last turn runs: that turn's latest step (its newest tool call, else a line of its text) as JSON
  -- (a SessionStep), as last read; null otherwise. Read for a tracked session and a filed one Orbit only observes.
  session_step TEXT,
  -- Whether a live Claude process holds it now (1: desktop or terminal), none does (0), or unknown (null: not a Claude
  -- session, or not probed). Background jobs count only while it is not known gone.
  desktop_running INTEGER,
  -- When Chad last looked at it (epoch ms): focused in Claude desktop or opened from Orbit, whichever is later.
  seen_at INTEGER,
  -- When Chad marked it done (epoch ms): finished with it, so it sits in Previous work until it is active again.
  marked_done_at INTEGER,
  -- Tasks' mark, as on runs.followups_through.
  followups_through TEXT,
  -- The native ref of the session (same provider) that started it as a side session; null when none is known.
  parent_ref TEXT,
  -- A provider can report a spawn before it resolves the parent session.
  agent_started INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (provider, native_ref)
);

CREATE INDEX IF NOT EXISTS idx_external_sessions_state ON external_sessions(state, last_activity_at);
CREATE INDEX IF NOT EXISTS idx_external_sessions_run ON external_sessions(run_id);

-- Turns of outside sessions (Claude and Codex) as their own records show them, for weekly agent hours: one row per
-- turn, keyed by its start (epoch ms) and its provider identity. ended_at is null while the turn runs; a later read of
-- the record moves it. Orbit's events can describe the same turn, with more precise wait times.
CREATE TABLE IF NOT EXISTS agent_turns (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  -- The provider's identity for the turn (a Codex turn id, the uuid of the Claude line that began it), which a fork's
  -- copy of the turn shares; '' when the record gives none. Copies are counted once by it. It is part of the key
  -- because Codex records starts in whole seconds, so two turns of one thread can share a start.
  turn_key TEXT NOT NULL DEFAULT '',
  -- Only timestamps, including waits recovered from provider histories.
  timing TEXT,
  PRIMARY KEY (provider, native_ref, started_at, turn_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_turns_started ON agent_turns(started_at);

-- Preserve individual worker identities until waits and fork copies have been removed.
CREATE TABLE IF NOT EXISTS agent_background (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  block_key TEXT NOT NULL,
  timing TEXT,
  PRIMARY KEY (provider, native_ref, block_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_background_ended ON agent_background(ended_at);

-- Only timing and worker identity, never request content.
CREATE TABLE IF NOT EXISTS agent_waits (
  worker TEXT NOT NULL,
  source TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  PRIMARY KEY (worker, source, started_at)
);

-- The activity (epoch ms) through which the hours scan read the session, including its jobs.
-- The record's own clock is kept separately to discover late parent events and close quiet open turns.
CREATE TABLE IF NOT EXISTS agent_turn_reads (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  activity INTEGER NOT NULL,
  partial INTEGER NOT NULL DEFAULT 0,
  read_since INTEGER, -- Earliest requested time. A null legacy mark needs the longer history.
  record_activity_at INTEGER, -- Parent clock at the read, independent of child activity.
  PRIMARY KEY (provider, native_ref)
);

-- Legacy calendar-week snapshot. Rolling comparisons use the execution ledger.
CREATE TABLE IF NOT EXISTS weekly_hours (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  week_start INTEGER NOT NULL,
  schedule TEXT NOT NULL,
  reset_provider TEXT,
  version INTEGER,
  capacity_ms INTEGER,
  previous_ratio REAL
);

-- Linear tickets sessions created or any of their Linear calls returned, read from the sessions' own tool calls and
-- results (Orbit has no Linear connection). Linear's updatedAt guards the link. Lookups can omit title and
-- description, so each keeps its own last observed updatedAt. These three dates are ISO text.
-- Status and status_type are guarded by state_at, the time that state held (a result's
-- updatedAt, else its result line's time; for the refresh lookup, when the lookup started; null when unknown, and a
-- state of unknown time only fills a ticket with none). url is null until a result names it (get_issue and list_issues
-- results carry none). key_at is when the current key was observed. refreshed_at is when the refresh lookup last
-- asked about it, found or not. All other times are epoch ms.
CREATE TABLE IF NOT EXISTS linear_tickets (
  id TEXT PRIMARY KEY,
  uuid TEXT,
  title TEXT NOT NULL,
  description TEXT,
  url TEXT,
  status TEXT,
  status_type TEXT,
  updated_at TEXT,
  title_updated_at TEXT,
  description_updated_at TEXT,
  state_at INTEGER,
  key_at INTEGER,
  refreshed_at INTEGER
);

-- Verified former keys point to the current record so a transcript replay cannot recreate a moved ticket.
CREATE TABLE IF NOT EXISTS linear_ticket_aliases (
  prior_id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES linear_tickets(id)
);

-- The session that created each ticket, keyed by the ticket alone: the first session recorded as creating it keeps it
-- (a forked transcript repeats its parent's creation). created_at (epoch ms) is when Linear created it, else when the
-- creating result line was written, else when it was read; creation order is created_at, then rowid. A ticket only
-- seen has no row.
CREATE TABLE IF NOT EXISTS session_tickets (
  ticket_id TEXT PRIMARY KEY REFERENCES linear_tickets(id),
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_tickets_session ON session_tickets(provider, native_ref);

-- How far each of a session's records has been read for tickets: its own record and, for Claude, its subagents'
-- records. Per file: the byte offset the next read starts at, and when it was read (epoch ms; 0 to read it again next
-- pass). A session with no record yet has one row with an empty path. The rows of a session no pass reads any more
-- (gone, or dismissed) are removed together once its newest read is longer ago than the retention window
-- (pruneScans). Any other session keeps its rows however long idle, since one without a row reads as never
-- scanned. reader_state keeps compact issue identities waiting for their verified page across reads.
CREATE TABLE IF NOT EXISTS ticket_scans (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  scanned_to INTEGER NOT NULL,
  scanned_at INTEGER NOT NULL,
  reader_state TEXT,
  PRIMARY KEY (provider, native_ref, path)
);

-- How far each of a session's records has been read for token usage, kept as ticket_scans is (the same rules for an
-- empty path, a read again, and pruning: pruneScans), with the usage reader's state where the read stopped
-- (reader_state, JSON: the last request counted, so one whose lines straddle two reads counts once, and the model a
-- record named before lines that do not; null for a fresh reader).
CREATE TABLE IF NOT EXISTS usage_scans (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  scanned_to INTEGER NOT NULL,
  scanned_at INTEGER NOT NULL,
  reader_state TEXT,
  PRIMARY KEY (provider, native_ref, path)
);

-- The tokens each of a session's records used, read up to its usage_scans row's scanned_to: summed per model and
-- variant (a sorted, comma-joined set such as 'fast' or 'long,us'; '' for none) in the units each provider bills, input
-- not counting the cached part. Tokens, not dollars, so a price change in a release reprices every session, and a model
-- the price table learns later is counted back to its first use. Only the long-context line is fixed when read (per
-- provider, LONG_PROMPT_ABOVE): a tier a provider later draws elsewhere needs its records read again. Every row belongs to its record's usage_scans row,
-- written first, and goes with it (a record no longer listed, or a session whose scans were pruned); a record read
-- again from its start (replaced, or a path seen first) has its rows replaced.
CREATE TABLE IF NOT EXISTS record_usage (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  model TEXT NOT NULL,
  variant TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  cache_write_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  web_searches INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, native_ref, path, model, variant),
  FOREIGN KEY (provider, native_ref, path) REFERENCES usage_scans (provider, native_ref, path) ON DELETE CASCADE
);

-- Claude cloud routines, read from sessions' own RemoteTrigger calls and results by the ticket scan (Orbit has no
-- claude.ai login). Per routine, the newest result that showed it, by seen_at (that result line's time, epoch ms),
-- whatever order records are read in; a field that result did not carry (a list has no next_run_at, a create no
-- last_run) keeps the stored value. enabled is 0 or 1, null when unknown; next_run_at and the last_run times are ISO
-- as shown; last_run_seen_at is the time of the result that showed the last run (epoch ms; a kept last run keeps its
-- own). Never the routine's prompt, connectors or failure text.
CREATE TABLE IF NOT EXISTS claude_routines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron_expression TEXT,
  enabled INTEGER,
  ended_reason TEXT,
  suspension_reason TEXT,
  next_run_at TEXT,
  last_run_status TEXT,
  last_run_fired_at TEXT,
  last_run_finished_at TEXT,
  last_run_session_id TEXT,
  last_run_seen_at INTEGER,
  seen_at INTEGER NOT NULL
);

-- A routine's recent runs from every list_runs result for it, merged by run id (each run as its newest result showed
-- it, seenAt being that result line's time, epoch ms): JSON [{id, status, workerStatus, createdAt, url, seenAt}],
-- newest first, capped. Apart from claude_routines, so runs read before the routine itself are kept.
CREATE TABLE IF NOT EXISTS claude_routine_runs (
  routine_id TEXT PRIMARY KEY,
  runs TEXT NOT NULL
);

-- The newest complete RemoteTrigger list (one row): the routine ids it held, as JSON, and its result line's time. A
-- routine it leaves out that no result showed since was deleted, and is not shown.
CREATE TABLE IF NOT EXISTS claude_routine_list (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  ids TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);

-- Claude artifacts the sessions' own Artifact calls showed, by address (https://claude.ai/artifact/<id>). published_at
-- is the newest publish result's line time (epoch ms; null when only a read showed it) and session_id the Claude
-- session whose line that was; title the newest title any result gave, at title_at; deleted_at the newest delete, which
-- hides it until a newer publish. Never a page's files, its data, or a result's other text.
CREATE TABLE IF NOT EXISTS claude_artifacts (
  url TEXT PRIMARY KEY,
  title TEXT,
  title_at INTEGER,
  published_at INTEGER,
  session_id TEXT,
  deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_claude_artifacts_live_session ON claude_artifacts(session_id, url)
  WHERE published_at IS NOT NULL AND (deleted_at IS NULL OR deleted_at < published_at);

-- The folder a session works in now, when it is not the one it started in: a session started in a main checkout
-- that moved into a worktree (Claude's EnterWorktree, or a cd that lasts), as its record's newest line names it. The
-- git chip, the worktree badge and the worktree cleanup on done follow it; the folder the session started in stays
-- its name and where it resumes. No row: it works where it started.
CREATE TABLE IF NOT EXISTS session_work_folders (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  folder TEXT NOT NULL,
  PRIMARY KEY (provider, native_ref)
);

-- Where each session folder's code stands in git, as Orbit last read it from the folder's own repository (never a
-- fetch), keyed by the absolute folder. head_sha is HEAD's full sha (null before a first commit); state is a GitState;
-- changed counts the files the working tree changed and ahead the commits the base branch lacks; base is that branch's
-- name (null when the repository has none Orbit could tell); common_dir is the repository's common git dir, where a
-- removed worktree's last commit is checked once; toplevel is the root of the worktree the folder read in, so a folder
-- read in another root (its worktree's .git went first, mid-removal) counts as gone rather than taking the outer
-- repository's state. gone is 1 once the folder no longer exists or is found mid-removal: the row then keeps the last
-- state read (merged once that check finds it) until the folder reads in its own root again.
CREATE TABLE IF NOT EXISTS git_progress (
  folder TEXT PRIMARY KEY,
  branch TEXT,
  head_sha TEXT,
  state TEXT NOT NULL,
  changed INTEGER NOT NULL,
  ahead INTEGER NOT NULL,
  base TEXT,
  common_dir TEXT NOT NULL,
  toplevel TEXT NOT NULL,
  gone INTEGER NOT NULL DEFAULT 0
);

-- A session's own name, once Chad renamed it in Orbit or Orbit read a title from its provider app. It comes before
-- every other title rule wherever the session shows. sync tracks a rename Orbit is pushing to the app: null when in
-- step (or Orbit-only), 'queued' until the session's process is next open, 'sending' while posted, 'failed' with
-- sync_error saying why. app_title is the last title read from the app; null until one was. Times are epoch ms.
CREATE TABLE IF NOT EXISTS session_titles (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  title TEXT NOT NULL,
  app_title TEXT,
  sync TEXT CHECK (sync IN ('queued', 'sending', 'failed')),
  sync_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, native_ref)
);

-- Follow-ups (the Tasks tab). Dates are YYYY-MM-DD, times epoch ms. A todo is soft deleted, never removed.
CREATE TABLE IF NOT EXISTS todos (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  due_on TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('manual', 'session')),
  -- The session it came from (provider and native ref, as external_sessions keys them) and the turn's key.
  source_provider TEXT,
  source_ref TEXT,
  source_turn TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'dismissed')),
  created_by TEXT NOT NULL CHECK (created_by IN ('chad', 'for_you')),
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by TEXT CHECK (closed_by IN ('chad', 'for_you')),
  deleted_at INTEGER,
  -- The task group it is in (task_groups), and the run it was last sent to and when; null when none.
  group_id TEXT REFERENCES task_groups(id),
  run_id TEXT,
  sent_at INTEGER,
  -- Who the task is for: yours (needs Chad), agent (an agent could do it) or check (only confirms a change). kind_at is
  -- when it got that kind (set at creation and on every change): a check goes stale from it.
  kind TEXT NOT NULL DEFAULT 'yours' CHECK (kind IN ('yours', 'agent', 'check')),
  kind_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_todos_state ON todos(state, closed_at);
CREATE INDEX IF NOT EXISTS idx_todos_source ON todos(source_provider, source_ref);

-- Every change to a todo, append-only (the triggers refuse an update or delete). before and after are JSON snapshots
-- of the fields the change touched, so undo restores `before` and appends a new event.
CREATE TABLE IF NOT EXISTS todo_events (
  id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES todos(id),
  kind TEXT NOT NULL CHECK (kind IN ('added', 'edited', 'closed', 'reopened', 'merged', 'dismissed')),
  "by" TEXT NOT NULL CHECK ("by" IN ('chad', 'for_you')),
  before TEXT,
  after TEXT NOT NULL,
  batch_id TEXT,
  at INTEGER NOT NULL,
  -- Why a close happened ('stale', 'session marked done', or Tasks' own words); null for a change with no reason.
  why TEXT
);
CREATE INDEX IF NOT EXISTS idx_todo_events_todo ON todo_events(todo_id);
CREATE TRIGGER IF NOT EXISTS todo_events_no_update BEFORE UPDATE ON todo_events BEGIN
  SELECT RAISE(ABORT, 'todo_events is append-only');
END;
CREATE TRIGGER IF NOT EXISTS todo_events_no_delete BEFORE DELETE ON todo_events BEGIN
  SELECT RAISE(ABORT, 'todo_events is append-only');
END;

-- Changes the Tasks session proposed instead of making (Suggests only mode, and a close of a manual todo).
CREATE TABLE IF NOT EXISTS todo_suggestions (
  id TEXT PRIMARY KEY,
  op TEXT NOT NULL,
  target_id TEXT REFERENCES todos(id),
  batch_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'dismissed', 'stale')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_todo_suggestions_state ON todo_suggestions(state, created_at);

-- Turn endings queued for the Tasks session: one per completed turn of tracked work (outside sessions, filed runs,
-- Orbit's runs), keyed by the turn key (16 hex characters of SHA-256 over endedAt and the final answer). final_text
-- is the answer's last 4,000 characters; app_summary (JSON) and wrap_up come from the app's state for the newest
-- turn only. consumed_at is set once a batch carrying the item has been applied; the row stays (a todo taken from it
-- names its session and turn), and its final_text, app_summary and wrap_up are cleared once that was longer ago
-- than the retention window (clearConsumedText; final_text to the empty string, since the column is NOT NULL).
CREATE TABLE IF NOT EXISTS todo_inputs (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  turn_key TEXT NOT NULL,
  session_title TEXT,
  folder TEXT,
  final_text TEXT NOT NULL,
  app_summary TEXT,
  wrap_up TEXT,
  queued_at INTEGER NOT NULL,
  consumed_at INTEGER,
  UNIQUE (native_ref, turn_key)
);
CREATE INDEX IF NOT EXISTS idx_todo_inputs_pending ON todo_inputs(consumed_at, queued_at);

-- Tasks gathered to screen and send together (the Tasks page's group cards). name is 1 to 60 characters; folder is
-- where its tasks with no usable source folder run. board_group_id is the Home group of its latest send. A group is
-- soft deleted (dissolved): batch_id is the batch that created it and dissolved_batch_id the one that dissolved it,
-- so undoing either batch reverses it.
CREATE TABLE IF NOT EXISTS task_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  folder TEXT,
  created_by TEXT NOT NULL CHECK (created_by IN ('chad', 'housekeeping')),
  created_at INTEGER NOT NULL,
  board_group_id TEXT REFERENCES board_groups(id),
  batch_id TEXT,
  dissolved_batch_id TEXT,
  deleted_at INTEGER,
  -- Extra folders its sends start sessions with, beyond the folder: a JSON list of absolute paths; null for none.
  extra_folders TEXT
);

-- Each screen of a task by housekeeping, append-only: could an agent working alone do it now? text is the task's text
-- it judged (a screen is the task's current one while that is still its text); rewrite is a clearer text, only for
-- needs_detail. The pass rate reads each task's first screen.
CREATE TABLE IF NOT EXISTS task_screens (
  id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES todos(id),
  text TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('ready', 'needs_detail', 'human_only', 'not_needed')),
  reason TEXT NOT NULL,
  rewrite TEXT,
  backend TEXT NOT NULL,
  model TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_screens_todo ON task_screens(todo_id, at);
CREATE INDEX IF NOT EXISTS idx_task_screens_at ON task_screens(at);
CREATE TRIGGER IF NOT EXISTS task_screens_no_update BEFORE UPDATE ON task_screens BEGIN
  SELECT RAISE(ABORT, 'task_screens is append-only');
END;
CREATE TRIGGER IF NOT EXISTS task_screens_no_delete BEFORE DELETE ON task_screens BEGIN
  SELECT RAISE(ABORT, 'task_screens is append-only');
END;

-- Each send decision for a task, append-only: sent (with the run it started) or held back by Chad, and the screen
-- he saw when he decided (null when it had none).
CREATE TABLE IF NOT EXISTS task_sends (
  id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES todos(id),
  screen_id TEXT REFERENCES task_screens(id),
  decision TEXT NOT NULL CHECK (decision IN ('sent', 'held')),
  run_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_sends_todo ON task_sends(todo_id);
CREATE TRIGGER IF NOT EXISTS task_sends_no_update BEFORE UPDATE ON task_sends BEGIN
  SELECT RAISE(ABORT, 'task_sends is append-only');
END;
CREATE TRIGGER IF NOT EXISTS task_sends_no_delete BEFORE DELETE ON task_sends BEGIN
  SELECT RAISE(ABORT, 'task_sends is append-only');
END;

-- Saved attachments known to be named, by id (the uuid a file is saved under): those of a reply sent into a live
-- session, noted as it goes since no event records it, and those the retention sweep found a stored message event to
-- name, kept so the events are not read for them again. Rows are only ever added. A file with no row here is not yet
-- unnamed: the sweep reads the message events before it removes one, and never removes one saved before this record
-- began (attachmentRefs.ts keeps when in settings; retention.ts).
CREATE TABLE IF NOT EXISTS attachment_refs (
  id TEXT PRIMARY KEY
) WITHOUT ROWID;

-- Chad's board arrangement. A group is a stacked card of session cards; a dissolved group is soft deleted
-- (dissolved_at set) and keeps no members. Times are epoch ms.
CREATE TABLE IF NOT EXISTS board_groups (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  dissolved_at INTEGER
);

-- One row per board card Chad arranged, by its card key (src/shared/board.ts): `provider:nativeRef` or `run:<id>` for
-- a session, `group:<id>`. group_id is the live group a session card is in; pinned_at is when Chad pinned
-- it and pin_position its place in the pinned tabs (a new pin goes last; Chad can reorder). A row with neither a group
-- nor a pin is removed.
CREATE TABLE IF NOT EXISTS board_cards (
  card_key TEXT PRIMARY KEY,
  group_id TEXT REFERENCES board_groups(id),
  pinned_at INTEGER,
  pin_position INTEGER
);
CREATE INDEX IF NOT EXISTS idx_board_cards_group ON board_cards(group_id);

-- Chad's groups of sites on the Sites tab (src/shared/siteGroups.ts), made the way board groups are. A dissolved group
-- is soft deleted (dissolved_at set) and keeps no members. Times are epoch ms.
CREATE TABLE IF NOT EXISTS site_groups (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  dissolved_at INTEGER
);

-- One row per grouped site, by its site key (Site.key or CollectionSite.key), naming the live group it is in. A site in
-- no group has no row.
CREATE TABLE IF NOT EXISTS site_group_members (
  site_key TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES site_groups(id)
);
CREATE INDEX IF NOT EXISTS idx_site_group_members_group ON site_group_members(group_id);

-- One row per pinned site, by stable source or installation key. SQLite assigns the position on insert.
CREATE TABLE IF NOT EXISTS site_pins (
  position INTEGER PRIMARY KEY,
  site_key TEXT NOT NULL UNIQUE
);

-- Messages Orbit holds for a run (kind 'run', key the run id) or an outside session not yet filed (kind 'outside', key its
-- id) until they may go: behind a slash command, or until the session is quiet where it runs. A row goes once the run
-- records its message, or once it is sent or dropped; what is left at a launch goes out then (outbox.ts).
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  message TEXT NOT NULL,
  error TEXT,
  -- 1 while its send is under way: one found so at a launch may have reached the session already.
  sending INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_by_key ON outbox(kind, key, id);

-- Pending only. Delivery moves a reminder into session_notices in one transaction.
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  link TEXT NOT NULL,
  session TEXT NOT NULL,
  task_id TEXT,
  message TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  time_zone TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(due_at);
CREATE INDEX IF NOT EXISTS idx_reminders_task ON reminders(task_id, due_at) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_reminders_request ON reminders(link, due_at, message, coalesce(task_id, ''));

-- Notifications sessions sent (the orbit server's notify tool), as the bell lists them beside release notes: kept from the
-- notify call, whether or not macOS showed it, the newest MAX_NOTIFICATIONS of them (notifications.ts). `session` is the
-- sending session's title then, `link` the orbit:// link that opens it.
CREATE TABLE IF NOT EXISTS session_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  session TEXT NOT NULL,
  link TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  -- 1 for a session entering Needs you (Orbit's own notice), 0 for what a session sent (the notify tool).
  needs_you INTEGER NOT NULL DEFAULT 0,
  -- Orbit's notice that a setting started sending session content to a provider (a SendingId, settingKeys.ts), kept
  -- with no session or link; null for a session's.
  sending TEXT,
  -- 0 until a sending notice has been shown on the desktop (each is shown once); every other notice is shown as sent.
  shown INTEGER NOT NULL DEFAULT 1
);

-- Like mobile history, the message index keys the append-only event log by rowid.
-- Older events are indexed in resumable batches. The first message remains in the session index too.
CREATE VIRTUAL TABLE IF NOT EXISTS message_search_fts USING fts5(
  text, scope, content = '', contentless_delete = 1, tokenize = 'trigram'
);

-- Oversize messages stay searchable directly from the log until every posting segment is built.
-- next is the next UTF-16 offset, segment the next posting within the event's rowid range.
CREATE TABLE IF NOT EXISTS large_messages (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL,
  next INTEGER,
  pending_folder TEXT,
  segment INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_large_messages_pending ON large_messages(id) WHERE next IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_large_messages_run_pending ON large_messages(run_id, id) WHERE next IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_large_messages_folder_pending ON large_messages(pending_folder) WHERE next IS NOT NULL;
CREATE VIRTUAL TABLE IF NOT EXISTS large_message_fts USING fts5(
  text, scope, content = '', contentless_delete = 1, tokenize = 'trigram'
);

-- In particular, deleting the last event can let SQLite reuse its rowid on the next append.
CREATE TRIGGER IF NOT EXISTS message_search_delete AFTER DELETE ON events
WHEN old.type = 'message' BEGIN
  DELETE FROM message_search_fts WHERE rowid = old.rowid;
  DELETE FROM large_message_fts WHERE rowid >= old.rowid * 65536
    AND rowid < old.rowid * 65536 + (SELECT segment FROM large_messages WHERE id = old.rowid);
  DELETE FROM large_messages WHERE id = old.rowid;
END;

-- A stable token per indexed run. Keep the current folder here so a move updates one row.
-- last_id is an upper bound on any indexed hit in the run and orders folder searches.
CREATE TABLE IF NOT EXISTS message_search_runs (
  key INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
  folder TEXT,
  last_id INTEGER NOT NULL,
  last_large_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_message_search_folder ON message_search_runs(folder, last_id DESC);
CREATE INDEX IF NOT EXISTS idx_message_search_large_folder ON message_search_runs(folder, last_id DESC)
WHERE last_large_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS message_search_run_move AFTER UPDATE OF folder ON runs
WHEN old.folder IS NOT new.folder BEGIN
  UPDATE message_search_runs SET folder = rtrim(nullif(new.folder, ''), '/') WHERE run_id = new.id;
END;

CREATE TRIGGER IF NOT EXISTS large_message_search_pending_move AFTER UPDATE OF folder ON runs
WHEN old.folder IS NOT new.folder BEGIN
  UPDATE large_messages SET pending_folder = rtrim(nullif(new.folder, ''), '/')
  WHERE run_id = new.id AND next IS NOT NULL;
END;

-- Search over tracked sessions: outside sessions awaiting filing and runs, by title, first message and folder.
-- session_search_index is the keyed content table the triggers keep in step, session_search_fts indexes its text and follows it by rowid, and ensureSessionIndex (sessionIndex.ts) refills
-- it at launch whenever the stored copy of the view's definition differs from the view (so a change to what is indexed
-- reaches every database once). Every trigger here is dropped and recreated, like the view, so a changed body reaches
-- an existing database too.
CREATE TABLE IF NOT EXISTS session_search_index (
  id INTEGER PRIMARY KEY,
  kind TEXT,
  ref_id TEXT,
  text TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_search_ref ON session_search_index(kind, ref_id);
-- The first line is the title. A handoff by name never searches messages or folders.
CREATE INDEX IF NOT EXISTS idx_session_search_title ON session_search_index(
  substr(text, 1, instr(text, char(10)) - 1)
);

CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(
  text, content = 'session_search_index', content_rowid = 'id', tokenize = 'trigram'
);

DROP TRIGGER IF EXISTS session_search_fts_ins;
CREATE TRIGGER session_search_fts_ins AFTER INSERT ON session_search_index BEGIN
  INSERT INTO session_search_fts (rowid, text) VALUES (new.id, new.text);
END;
DROP TRIGGER IF EXISTS session_search_fts_del;
CREATE TRIGGER session_search_fts_del AFTER DELETE ON session_search_index BEGIN
  INSERT INTO session_search_fts (session_search_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

-- What the session index holds, defined once. A tracked session is one row, so every word of a query can match
-- anywhere in it: an outside session awaiting filing ('outside', by its id) or a run ('run', by its run id).
-- Its text is three lines:
-- - its name: its own (session_titles) first, as on its card;
-- - its first message, 16,000 characters of it at most (INDEXED_MESSAGE_CHARS in sessionIndex.ts, which a test holds
--   every substr below to): far past what anyone types, while a pasted multi-megabyte log does not fill the index. A
--   run's is its instruction and, for a session started outside Orbit, that session's own first message. Claude
--   records a slash command as wrapper tags; a card shows "/name args" (outsideLine), so the tags are taken out and
--   the name has its one slash whether or not the record kept it, or "command" would match every such session;
-- - its folder as its card shows it: from ~ when under the home folder settings holds as search.home.
DROP VIEW IF EXISTS session_search_rows;
CREATE VIEW session_search_rows (kind, ref_id, text) AS
  SELECT kind, ref_id,
    name || char(10)
    || replace(replace(replace(replace(replace(replace(replace(message,
         '<command-name>/', ' /'), '<command-name>', ' /'), '</command-name>', ' '),
         '<command-message>', ' '), '</command-message>', ' '), '<command-args>', ' '), '</command-args>', ' ')
    || char(10)
    || CASE WHEN folder = home THEN '~'
         WHEN substr(folder, 1, length(home) + 1) = home || '/' THEN '~' || substr(folder, length(home) + 1)
         ELSE coalesce(folder, '') END
  FROM (
    SELECT 'outside' AS kind, es.id AS ref_id, coalesce(st.title, es.title, '') AS name,
        substr(es.first_message, 1, 16000) AS message, es.folder AS folder, h.value AS home
      FROM external_sessions es
      LEFT JOIN session_titles st ON st.provider = es.provider AND st.native_ref = es.native_ref
      LEFT JOIN settings h ON h.key = 'search.home'
      WHERE es.state = 'new'
    UNION ALL
    SELECT 'run', r.id, coalesce(st.title, r.generated_title, r.title, ''),
        substr(r.instruction, 1, 16000) || char(10)
        || coalesce((SELECT substr(es.first_message, 1, 16000) FROM external_sessions es
             WHERE es.run_id = r.id AND r.origin = 'external' ORDER BY es.created_at, es.id LIMIT 1), ''),
        r.folder, h.value
      FROM runs r
      LEFT JOIN session_titles st ON st.provider = r.provider AND st.native_ref = r.native_ref
      LEFT JOIN settings h ON h.key = 'search.home'
  );

-- One trigger for each write Orbit makes to something indexed. An update only replaces a row when a field it reads
-- changed: the outside watcher rewrites a listed session's title, first message and folder on every scan, mostly
-- unchanged. Filing or dismissing (state) takes the session's own row out; filing (run_id) gives the run
-- it became its first message.
DROP TRIGGER IF EXISTS session_search_outside_ins;
CREATE TRIGGER session_search_outside_ins AFTER INSERT ON external_sessions BEGIN
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'outside' AND ref_id = new.id;
END;
DROP TRIGGER IF EXISTS session_search_outside_upd;
CREATE TRIGGER session_search_outside_upd AFTER UPDATE OF title, first_message, folder, state, run_id ON external_sessions
WHEN old.title IS NOT new.title OR old.first_message IS NOT new.first_message OR old.folder IS NOT new.folder
  OR old.state IS NOT new.state OR old.run_id IS NOT new.run_id BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = old.id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'outside' AND ref_id = new.id;
  DELETE FROM session_search_index WHERE kind = 'run' AND ref_id = new.run_id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'run' AND ref_id = new.run_id;
END;
-- The watcher drops a session's row once a run of Orbit's has its provider session.
DROP TRIGGER IF EXISTS session_search_outside_del;
CREATE TRIGGER session_search_outside_del AFTER DELETE ON external_sessions BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = old.id;
END;

-- Runs: a generated title and a name (through its native ref) change its first line. Nothing else of a run that is
-- indexed changes after it is made.
DROP TRIGGER IF EXISTS session_search_run_ins;
CREATE TRIGGER session_search_run_ins AFTER INSERT ON runs BEGIN
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'run' AND ref_id = new.id;
END;
DROP TRIGGER IF EXISTS session_search_run_upd;
CREATE TRIGGER session_search_run_upd AFTER UPDATE OF generated_title, native_ref, folder ON runs
WHEN old.generated_title IS NOT new.generated_title OR old.native_ref IS NOT new.native_ref OR old.folder IS NOT new.folder BEGIN
  DELETE FROM session_search_index WHERE kind = 'run' AND ref_id = old.id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'run' AND ref_id = new.id;
END;

-- A session's own name is its card's title: naming or renaming one replaces the rows of its provider session (at most
-- one outside session, by the table's unique key; any runs under that native ref).
DROP TRIGGER IF EXISTS session_search_title_ins;
CREATE TRIGGER session_search_title_ins AFTER INSERT ON session_titles BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  DELETE FROM session_search_index WHERE kind = 'run' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'run' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
END;
DROP TRIGGER IF EXISTS session_search_title_upd;
CREATE TRIGGER session_search_title_upd AFTER UPDATE OF title ON session_titles WHEN old.title IS NOT new.title BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  DELETE FROM session_search_index WHERE kind = 'run' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'run' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
END;

-- Shifts (docs/superpowers/specs/2026-12-10-shifts-simplify-design.md): work queued in groups (the built-in Night shift,
-- custom ones) or in none (Queued), and the runs a started group becomes, each item run as an ordinary session in its
-- own git worktree. Times are epoch ms. The Night shift group's row is made by migrate (db.ts).
CREATE TABLE IF NOT EXISTS shift_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('night', 'custom')),
  created_at INTEGER NOT NULL
);

-- A started group: its name as it started, and the cutoff no item starts after (null for none). The runner reads the
-- open ones on every session change (shift_runs_open).
CREATE TABLE IF NOT EXISTS shift_runs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  stop_starting_at INTEGER,
  finished_at INTEGER,
  stopped_at INTEGER
);
CREATE INDEX IF NOT EXISTS shift_runs_open ON shift_runs(started_at) WHERE finished_at IS NULL;

-- A piece of work: in a group (group_id), Queued (neither group nor run), or in a run (shift_run_id), where phase and
-- the columns after it say how it went. Removed items keep their row (removed_at).
CREATE TABLE IF NOT EXISTS shift_items (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  folder TEXT NOT NULL,
  -- Its model and effort; null for the shift model (Settings > Shifts).
  model TEXT,
  effort TEXT,
  -- One shell command line Orbit runs in its workspace when its turn ends; empty for none.
  check_command TEXT NOT NULL DEFAULT '',
  -- The thread it was added from (a run id); null when none.
  source_run_id TEXT,
  delegation TEXT,
  group_id TEXT REFERENCES shift_groups(id),
  shift_run_id TEXT REFERENCES shift_runs(id),
  position INTEGER NOT NULL,
  removed_at INTEGER,
  -- ShiftItemPhase once in a run, and why when there is more to say; null before.
  phase TEXT,
  phase_detail TEXT,
  -- Its session's run, and where that works: its worktree (on its own branch, made from base_commit) or its folder.
  run_id TEXT,
  workspace TEXT,
  branch TEXT,
  base_commit TEXT,
  -- Its worktree's repository's common git dir, where its branch lives (shifts/tidy.ts finds it there once the worktree
  -- and the folder it came from are gone).
  common_dir TEXT,
  -- The newest run of its check: ShiftCheckResult, and why or the tail of a failure.
  check_result TEXT,
  check_detail TEXT,
  -- What its session changed (JSON ShiftChanges), the first lines of its last message, and its repair turns.
  changes TEXT,
  summary TEXT,
  repairs INTEGER NOT NULL DEFAULT 0,
  -- When the sweep left nothing of it, its run long finished (shifts/tidy.ts): its worktree, branch and check logs
  -- gone. Null until then, a branch holding work held nowhere else included.
  tidied_at INTEGER
);
CREATE INDEX IF NOT EXISTS shift_items_group ON shift_items(group_id);
CREATE INDEX IF NOT EXISTS shift_items_shift_run ON shift_items(shift_run_id);
CREATE INDEX IF NOT EXISTS shift_items_run ON shift_items(run_id);

-- The turn authorized to delegate, and each worker it started. Keep the limits across a relaunch.
CREATE TABLE IF NOT EXISTS delegation_turns (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  -- The original request survives turn end (seq = -1). A shift repair uses its workers and remaining budget.
  request_seq INTEGER
);
CREATE TABLE IF NOT EXISTS delegation_workers (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  lead_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  corrected INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_delegation_lead ON delegation_workers(lead_id, seq);

-- A user-directed launch permits later sends only into this child, in the same project.
CREATE TABLE IF NOT EXISTS directed_child_projects (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  parent_key TEXT NOT NULL,
  request_run_id TEXT NOT NULL,
  request_seq INTEGER NOT NULL,
  provider TEXT NOT NULL,
  folder TEXT NOT NULL,
  identity TEXT NOT NULL,
  UNIQUE (request_run_id, request_seq, provider, folder)
);

-- One independent handoff per composer request. Keep its source for tracker restrictions only, outside the card tree.
CREATE TABLE IF NOT EXISTS parent_session_starts (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  request_run_id TEXT NOT NULL,
  request_seq INTEGER NOT NULL,
  UNIQUE (request_run_id, request_seq)
);

-- An agent-created Scratch child has its own workspace and transfer rules.
CREATE TABLE IF NOT EXISTS side_workspaces (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  parent_key TEXT NOT NULL,
  folder TEXT NOT NULL,
  identity TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  retired INTEGER NOT NULL DEFAULT 0
);

-- A result is a stable copy, independent of later revisions and expiry of the working folder.
CREATE TABLE IF NOT EXISTS side_results (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  message_seq INTEGER NOT NULL,
  folder TEXT NOT NULL,
  files TEXT NOT NULL,
  PRIMARY KEY (run_id, message_seq)
);

-- A single encrypted phone grant and its write receipts. Neither table stores message text.
CREATE TABLE IF NOT EXISTS mobile_grant (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  sealed BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS mobile_starts (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  run_id TEXT,
  card TEXT,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mobile_receipts (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  status TEXT NOT NULL
);

-- Session rows can only narrow global and project grants.
CREATE TABLE IF NOT EXISTS tracker_policies (
  scope TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  revision TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tracker_run_folders (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  directory TEXT -- NULL after a confirmed change, distinct from a run started before folder tracking
);

-- A provider refusal cannot be reset by changing Orbit settings or reconnecting a tracker.
CREATE TABLE IF NOT EXISTS tracker_provider_refusals (
  session_key TEXT PRIMARY KEY,
  operation TEXT -- Reviewed category only. Older refusals have no operation.
);

-- plugin_id holds the complete repository, owner and manifest key for each installation.
-- The active and rollback references switch together.
CREATE TABLE IF NOT EXISTS plugin_installations (
  plugin_id TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

-- Orbit remembers the selected route outside guest-writable records. Forget it on uninstall.
CREATE TABLE IF NOT EXISTS plugin_connections (
  source TEXT PRIMARY KEY REFERENCES plugin_installations(plugin_id) ON DELETE CASCADE,
  provider TEXT NOT NULL, account_hash TEXT NOT NULL, revision TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_records (
  plugin_id TEXT NOT NULL REFERENCES plugin_installations(plugin_id) ON DELETE CASCADE,
  source TEXT NOT NULL, workspace TEXT NOT NULL, account TEXT NOT NULL,
  revision INTEGER NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (source, workspace, account)
);
CREATE TABLE IF NOT EXISTS plugin_launches (
  plugin_id TEXT NOT NULL REFERENCES plugin_installations(plugin_id) ON DELETE CASCADE,
  source TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  workspace TEXT NOT NULL, account TEXT NOT NULL, item TEXT, project TEXT, started_at INTEGER NOT NULL,
  PRIMARY KEY (source, run_id)
);
CREATE TABLE IF NOT EXISTS plugin_erased (source TEXT PRIMARY KEY);

-- Kept on request across uninstall. Restore only after fresh consent to the same GitHub source.
CREATE TABLE IF NOT EXISTS plugin_retained_records (
  plugin_id TEXT NOT NULL, source TEXT NOT NULL, workspace TEXT NOT NULL, account TEXT NOT NULL,
  revision INTEGER NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (source, workspace, account)
);
CREATE TABLE IF NOT EXISTS plugin_retained_launches (
  plugin_id TEXT NOT NULL, source TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  workspace TEXT NOT NULL, account TEXT NOT NULL, item TEXT, project TEXT, started_at INTEGER NOT NULL,
  PRIMARY KEY (source, run_id)
);

-- Stable local addresses for keys that need to stay inside the host.
CREATE TABLE IF NOT EXISTS orbit_object_ids (
  kind TEXT NOT NULL CHECK (kind IN ('task', 'site', 'agent', 'group', 'meeting', 'project', 'shift', 'reminder')),
  id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  PRIMARY KEY (kind, id),
  UNIQUE (kind, object_key)
) WITHOUT ROWID;

-- One unordered edge. A dismissed row prevents refreshes from restoring the relationship.
CREATE TABLE IF NOT EXISTS linked_work (
  first_url TEXT NOT NULL,
  second_url TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual', 'agent')),
  dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1)),
  PRIMARY KEY (first_url, second_url),
  CHECK (first_url < second_url)
) WITHOUT ROWID;
-- Reference replacement must also find dismissed relationships.
CREATE INDEX IF NOT EXISTS idx_linked_work_replacement ON linked_work(second_url);
CREATE INDEX IF NOT EXISTS idx_linked_work_first ON linked_work (first_url, second_url, source) WHERE dismissed = 0;
CREATE INDEX IF NOT EXISTS idx_linked_work_second ON linked_work (second_url, first_url, source) WHERE dismissed = 0;
