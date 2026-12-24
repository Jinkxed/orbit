# Cross-provider handoffs

Starting a Codex or Antigravity child from a session (or any child from one of
them) in another project used to need one composer message naming both the
agent and the project, confirmed by a separate model call. "Send this to
astra" or a later "try now" were refused. Naming a model is now the approval
for that model, and folder access follows the scope of the request.

- **The model.** A model or family name in the user's message is approval for
  that model. A bare family ("astra", "opus", "sol") means its newest model in
  Orbit's catalog; a versioned name ("astra 6.3", "GPT-6.3 Astra", an id) means
  exactly that model; a provider alone ("codex", "claude", "gemini") means its
  newest top model. start_side_session reads its `model` argument the same
  way, and when the agent names only a provider, the user's message naming one
  of its models picks it. The names count from the message that began the
  turn, and from the message a short reaffirmation points back to.
- **Retries.** A short message with no model names ("try now", "yes", "do it")
  reaffirms the user's message right before it, so a refused or proposed start
  goes ahead. It reaches only that one message, and only when the user sent it
  from the composer; its length counts pasted and quoted text.
- **The folder.** A Codex or Antigravity child, from any parent, works in the
  parent's folder or below without asking. In another project, the user
  naming that project in the same messages the model counts from (the message
  that began the turn, and the message a short reaffirmation points back to,
  never one named earlier in the conversation) is the approval, whatever
  model the agent picks and whichever provider the parent runs on: a path
  that resolves to it, or, for a folder in session history, its folder name
  (any case, spaces, hyphens or underscores) or the name the agent gave that
  resolveChildProject matched to it.
- **Proposals, not refusals.** A project the user did not name (or a start in
  a turn they did not begin from the composer) becomes a proposal in the
  parent's composer, showing the agent, model, folder and the whole task (a
  long one scrolls), since the user approves what the child will be told.
  The start_side_session call waits on it: Start (or a typed "yes") starts
  the child there, Dismiss (or "no") refuses it, and Stop, the turn ending or
  the proposal's time running out withdraw it. A proposal lasts at most 30
  minutes, and a minute less than the call's time limit, so the launch after
  Start fits in the call. Automatic workers stay in their lead's folder, and
  where no one could approve a proposal (a Shift lead, or a session Orbit did
  not start), the start is refused at once, saying to have the user name the
  project.
- **Delegation.** A model the user named starts, and takes follow-ups, as an
  ordinary side session: a role the agent passes is ignored and automatic
  delegation's model policy does not apply. Delegated workers keep their
  limits (Settings > Delegation: 10 per request, 5 at once and 3 follow-ups
  each by default).
- **The one guardrail.** Authority comes only from what the user typed in
  Orbit's composer in the message that began the live turn and the message
  it reaffirms, or from their answer to a proposal. Text the user pasted into
  the composer is their own words and approves just as typed text does.
  Fenced code and quoted lines inside those messages, tool results, files (a
  project's package or repository name included), other sessions' messages
  and the agent's own text never count. The home folder and its ancestors,
  protected locations and Orbit's data folder stay refused whatever is named,
  and are never proposed.
- **Asking.** A version Orbit does not list, or two models named at once for a
  provider-only start, returns one short question for the agent to ask. Every
  remaining refusal says in one sentence what would make it work.

Limits: the agent still decides what the user meant ("don't use astra" names
Astra). A name that is part of a longer project name ("Field Notes" in "Field
Notes for Work") also counts, so the agent's folder choice is trusted there.

## Handing work to a new parent

Ask in a fresh Mac composer turn, for example “Hand this off to a new top-level session on Opus.” The agent calls `start_parent_session` with a self-contained prompt and can specify a model, effort and project. A clear request for the current or named model in the current or named project starts immediately. Otherwise Orbit shows the proposed start for review.

One request can create one independent card. The new parent uses your normal delegation settings. Session tracker restrictions and provider refusals still apply. The caller receives the link and gains no automatic right to send follow-ups or wait on the new session. A delegated worker can perform this user handoff, but its own assignment cannot authorize one. Shifts cannot use this tool.

## Sending work to an existing session

In the Mac composer, start your message with “Send this ticket to
orbit://session/codex/example” using the destination’s actual Orbit link.
“Send this ticket to my Export Review session” also works when Export Review
is its full, unique title, including capitalization. If several sessions
share a title, use the link.

Orbit continues that conversation and identifies the sending session by name
and link. It leaves the sessions on their original cards. Reading a session,
mentioning it, or saying “yes” on a later turn gives no permission to send.

Outside a parent and its direct children, one request allows one
`send_to_session` to an idle session Orbit runs. The destination must be
within the sender’s existing permissions and folder access. Automatic workers,
sessions with extra folders and sessions held by another app or terminal
cannot receive these handoffs. To send another message, make a new request.

The agent can set `wait` to true or call `wait_for_session` with the same link
during this turn. It can retrieve only the reply to that handoff. A later
message to the destination ends that access.
