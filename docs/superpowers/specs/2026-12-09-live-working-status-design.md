# Live working status in the thread (TOOL-395)

## Intent

While a session works, Orbit's thread says only "Working" in its header. Below the last folded batch of tool calls there
is empty space until the next batch lands. The agent is doing something specific, but the person watching can't see what.
This change makes those moments say what the agent is doing and what it is thinking about, for Claude, Codex and Gemini
alike.

Why: OpenAI's GPT-5 prompting guide (tool preambles: "the longer the rollout, the bigger the difference these updates
make") and Anthropic's "Building effective agents" ("explicitly showing the agent's planning steps") both recommend
this. Buell & Norton's "The Labor Illusion" (Management Science, 2011) measured that people value a service more when
it shows its work, even when they wait longer.

## Decided (Chad, 2026-12-09)

He picked option 3: both parts, with the step line first and the thinking headline on top of it.

## Goals

- While a session's turn runs, the thread ends with a live block:
  - a thinking headline, when the agent has thought since it last wrote text ("Checking the layout constraints"),
  - the current step: the newest tool call with its icon and target ("Ran pnpm test"), else the newest line of text,
  - how long the turn has run.
- Claude and Codex return readable thinking: `--thinking-display summarized` for `claude -p`, and `summary: "auto"` on
  Codex's turn/start. Gemini's thoughts already arrive as text.
- The block applies to every session the thread can show while its turn runs: a run Orbit drives, whose step comes from
  its events, and an outside session Orbit observes, whose step comes from its record.

## Non-goals

- Orbit stores no thinking and shows none in the thread's history: its database keeps only the headline, and the headline appears only while the turn runs. Each CLI keeps its own record as it always has, so Claude's summarized thinking (asked for with `--thinking-display summarized`) lands in Claude's session file and in the keeper's owner-only buffer, beside the rest of that session.
  The event store keeps the headline (at most 90 characters), never the thinking itself.
- No change to the header's "Working" status, to board cards, or to the composer.
- No whimsical spinner verbs ("Pondering…"). Every word on the line comes from the agent's real activity.

## Anti-goals

- A line that lies: showing a stale step from a turn that already ended, or "Thinking" when nothing is happening.
- Layout jumps: the block must not push the thread around as its text changes (one line each, cut with an ellipsis).

## Design

Data:
- `SessionStep.thought?: string`, the headline (shared/text.ts `thoughtHeadline`: the opening bold heading, else the
  first sentence, at most 90 characters).
- `NormalizedEvent { type: 'thought'; text }`, emitted by each adapter with the headline only.
- Driven runs: the board's event step SQL (store/runs.ts) also reads the newest `thought` event of the running turn, but
  only one newer than the turn's newest assistant message. Text the agent wrote since says more than its earlier
  thinking.
- Observed sessions: each record reader that already computes the live step (claude/history.ts, codex/rollout.ts,
  gemini/transcript.ts) adds `thought` by the same rule. Claude's comes from non-empty thinking blocks, Codex's from
  reasoning items' summary text, and Gemini's from the step's thinking.
- `SessionThread.step?: SessionStep` is the step the board row has (outside/file.ts), set while the turn runs.

Providers:
- Claude: add `--thinking-display summarized` to the `-p` args (the flag the Agent SDK passes for
  `thinking.display: 'summarized'`). Emit `thought` for an assistant message's non-empty `thinking` block.
- Codex: `summary: 'auto'` on turn/start. Emit `thought` when a reasoning item completes with summary text.
- Gemini: collect `agent_thought_chunk` text per step and emit `thought` when the step moves on (a tool call, message
  text, or the turn's end), the same way message text is flushed.

UI (renderer/thread): a `LiveStatus` row as the thread list's last item while `data.step` is present, which is exactly
while the header says Working (not while the session waits on Chad, and not for an observed turn that stopped). The
first line is the working spinner with the headline in secondary tone, or with the step when there is no headline,
followed by the elapsed time in tertiary tone. The clock stays on that first line, because a second line only exists
when there is a headline. The second line is the step (StepLine). It is a polite live region, so a screen reader hears
what changes. Words the thread already shows just above (Gemini thinking shown as a step's text, a line of text the
agent just wrote) are left out of the block.

Known trade-off: Codex's `summary` on turn/start holds for the thread's later turns too, so a thread Orbit has run a
turn on asks for `auto` summaries even when the user's own config names another setting. Reading the config before each
session registers would reorder the adapter's start and resume paths for a small gain.

## Left to the builder

Exact spacing and type, following the thread's existing tools rows (body-sm, tertiary). Test fixtures for each record
format.
