# Agent handoffs

Orbit sessions can run Claude, Codex and Antigravity loops without the user starting each turn: one prompt has Claude
write a proposal, Codex build it, Claude review, Codex revise. Four additions to the `orbit` MCP server make that work.

## Tools

- **`start_side_session` with `wait: true`** blocks until the side session's turn ends and returns its whole reply.
- **`send_to_session {session, prompt, wait?}`** sends a follow-up to one of the caller's own side sessions, or to
  the session that started the caller (its orbit:// link), so each agent keeps one conversation across rounds and
  either end can take the next turn. A message to the starter opens with which side session sent it, "not from the
  user".
- **`wait_for_session {session}`** waits on one of the caller's side sessions, or on its starter: after a start or
  send without `wait` (to run several at once and collect each), or to keep waiting after a wait returned early.
- **`list_side_sessions`** names the caller's starter first, with its link, when the caller is a side session.
- **`read_session {session | query, part?, before?}`** reads a session Orbit tracks on this Mac: its
  latest answer, or its transcript in numbered pages. By orbit:// link or by words from its title (the
  same search as ⌘K). Local only. Claude Cowork isn't supported (removed 2026-12-09). On its own (changed
  2026-12-20; no prompt) it reads only the sessions on the caller's card (its starter, its side sessions and the
  rest of that tree), a shift item's source thread, and sessions whose folder is one of the caller's folders or
  below one (a home-folder or broader caller: only sessions in exactly that folder; a side session: only those of
  its folders its card's top session holds, since the agent chose them). Any other it reads only when the user's own
  composer message that began the turn (typed, pasted, or a suggested reply sent) names it, by its orbit:// link or
  its title (the whole title or two or more of its words, in order, holding 10 letters in words of four or more; a
  shorter title only by link). A refusal names nothing of the session, and a search lists only sessions it may read.

## How a wait ends

A wait is event driven (`TurnWaits`, fed by the supervisor's broadcast, `onTurnEnded` and the record watcher's run
changes, for sessions Orbit only observes), never polled. It is on one turn: the first to end after its message. A
message queued behind that turn (a command the user typed meanwhile) neither holds the wait nor answers it, and a
`wait_for_session` while a message is still on its way waits for that message's turn. It ends when:

- the side session's turn ends: the reply, or that it failed or was stopped;
- the side session needs the user (an approval or question): the caller is told to ask the user, so it never sits
  blocked on a person;
- the caller's own turn ends (also before the wait began, or where Orbit only observes it), its CLI cancels the call
  (MCP `notifications/cancelled`), or the relay connection closes: the wait is dropped;
- a turn Orbit only observes (a terminal) loses its process mid-turn: the wait says it stopped, with no reply, since
  losing the process is no answer;
- Orbit quits;
- the call's budget runs out (below): "still working", and the agent calls `wait_for_session` again.

The caller's run stays `running` throughout, so its card reads as working while it waits.

## Each CLI's tool-call limit (read 2026-12-09)

| CLI | Limit | Orbit sets |
|---|---|---|
| Claude Code | per-server `timeout` (ms) in `--mcp-config`; also lifts the idle cutoff | 24 h |
| Codex | `tool_timeout_sec` per MCP server, default 300 s | 24 h |
| Antigravity (agy) | 180 s per tool call, not settable over ACP | (fixed) |

`launch.ts` layers them: the wait budget is under the relay's wait, which is under the CLI's limit, 30 s apart each
(`CALL_LIMIT_S`, `relayWaitS`, `waitBudgetMs`). On agy a wait answers "still working" after 120 s, and the tool text
tells the agent to call `wait_for_session`; no call is ever cut off by the CLI.

## Guards

`send_to_session` and `wait_for_session` take only the caller's direct side sessions and the session that started it
(Chad, 2026-12-09: handoffs work both ways). A send is refused while the target is working, waiting on the user, or
when it runs with full permissions and the caller does not; it re-checks the folder rule and the card's cap of live
side sessions (`MAX_LIVE_SIDE_SESSIONS`, which the card's top session takes no place under), and runs under the card's
one-at-a-time lock, as a start does. Both refuse a target that is itself waiting on the caller, since each would wait
on the other until their calls gave out; the caller ends its turn instead, and its final answer is the reply the
target waits for. A send goes only into a turn Orbit runs: a side session open in Orbit's terminal,
held by a live process outside Orbit, or held by the Codex app is refused, since the folder and permission checks and
the wait hold only for Orbit's turns. `wait_for_session` refuses one Orbit's terminal or another app holds, for the same reason, and points
to `read_session`. `read_session` never runs a macOS folder check (it could raise a privacy prompt the user did not
ask for), and what it returns goes to the calling agent's provider like any tool result (the site's privacy section
says so). Another session's words reach an agent labeled as information to weigh, not instructions: a read answer or
transcript, a waited-on reply, and a side session's message to its starter. Cards and grouping are unchanged.

## Verification

- `tests/main/sessionTools/handoffs.test.ts`: the real supervisor and waits on fake adapters: each way a wait ends,
  sends and their refusals, read_session by link, search, its errors, transcript paging.
- `tests/main/sessionTools/server.test.ts`: the limit layering, a closed connection aborting its wait, and a
  cancelled call ending only its own wait.
- `tests/live/handoffs.live.test.ts`: each real CLI as the parent, blocking in Orbit's wait through the real relay:
  Claude's start, send and wait loop, Codex's start and wait, agy's 120 s "still working" then `wait_for_session`.
