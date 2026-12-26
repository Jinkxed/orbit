# Provider support on Mac

[Install Orbit](../README.md#install) and sign in using the provider’s own tool. ChatGPT sessions use Codex. Gemini uses Antigravity. [GitHub Copilot CLI](copilot.md) supports interactive sessions on Mac with one project folder and manual approvals.

In Settings → Providers, choose **Compare supported features** to see the comparison with your available models. The phone app row below refers to each provider’s remote controls. [Orbit for iPhone](using-orbit.md#connect-an-iphone) is a separate companion for eligible Claude, Codex and Gemini sessions.

|Feature|Claude|ChatGPT|Gemini|Copilot|
|---|---|---|---|---|
|Start and resume sessions|Yes|Yes|Yes|Yes|
|Install the agent from Orbit|Yes|Yes; installs the ChatGPT app|Yes|Yes, with Homebrew|
|Choose the model|Yes|Yes|What the account offers (Hydrogen on the starter quota)|Default or models reported by a session|
|OpenRouter's Auto and Auto Code models|No|Yes; with an OpenRouter key, still on a ChatGPT sign-in|No|No|
|Effort|Low to Max|Low to Ultra|Low to Extra high|CLI default|
|Fast mode (in the model menu)|Opus 5.5, Fable 5.2 (Claude Code 2.1.321+)|Yes|No|No|
|Image attachments|Yes; only a path into another app's session|Yes|Yes|When the model accepts images|
|PDF attachments|Yes; only a path into another app's session|Yes; read from its saved path|Yes; read from its saved path|By saved path|
|Other file attachments (any type)|Yes; read from its saved path|Yes; read from its saved path|Yes; read from its saved path|By saved path|
|Answer approvals and questions|Yes|Yes|Approvals, Allow or Deny only|Approvals and supported forms|
|Approvals for sessions started outside Orbit|Yes|After a one-time trust step|No|No|
|Remote control in the provider’s phone app (off by default)|Yes, in the Claude app|Yes, in the ChatGPT app, when the ChatGPT app's Control this Mac is off|No|No|
|Sessions from other apps on the board|Yes|Yes|No|No|
|Reply into a session another app holds|Yes|Yes|No|No|
|Open in Claude, Open in Codex|Yes; the Claude app adds one Orbit started|Yes, except sessions on OpenRouter|No|No|
|Automatic model delegation|Yes|Yes|Yes|No|
|Child sessions (fresh or fork)|Yes|Yes|Yes|Fresh only|
|Agent handoffs (send to, wait on and read sessions)|Yes|Yes|Yes; a long wait answers that it is still working, and the agent waits again|When session tools are enabled|
|Review preference changes from a session|Mac composer with session tools|Mac composer with session tools|Mac composer with session tools|Mac composer with session tools|
|Read-only Orbit capability discovery|Yes, when session tools are connected|Yes, when session tools are connected|Yes, when session tools are connected|Yes, when session tools are connected|
|Computer use|Yes|Yes|No|No|
|MCP servers and plugins from your own setup|Yes|Yes|No|Through Copilot CLI|
|Live MCP progress in a Mac session|Elapsed tool time when reported|Task status when reported|No|Tool progress when reported|
|! shell commands|Yes|Yes|Yes|Yes|
|Terminal in a session: the agent's own CLI, or your shell|Yes; Orbit steps aside while it runs|Yes; shared live with Orbit|Yes; Orbit steps aside while it runs|Orbit steps aside while it runs|
|Slash commands and skills from every provider|Yes|Yes|Yes|Supported commands reported by Copilot|
|Skills anywhere in a message, not just first|Yes|Yes|Not yet tried|First word only|
|@ file mentions in the composer|Yes|Yes|Yes|Yes|
|Multiple folders in a session|Yes|Yes|Yes|No|
|Rename synced with the provider|Claude desktop, while running|Yes|Orbit only|Orbit only|
|Housekeeping (titles, waiting checks)|Yes|Yes; Linear ticket checks run on Claude|Yes; Linear ticket checks run on Claude|No|
|Search recorded prompts and replies with ⌘K|Yes|Yes|Yes|Yes|
|Tasks|Yes|Yes|Yes|No|
|Shifts: work run while you are away, on a schedule or by hand|Yes|Yes|Yes|No|
|Recovery after a restart|Yes|Yes|Yes|Yes|
|Worktree cleanup when marked done|Yes|Yes|Yes|Yes|
|Voice|Turn by turn|Live in Orbit sessions, else turn by turn|Turn by turn, not yet tried|Turn by turn|

## Experimental

- ChatGPT dot: your dot as one ongoing session, with its confirmations, the tasks it starts, and batched updates on your sessions and new agent work for its notes.

## Not supported

- Claude Cowork and chat sessions (Claude Code only supported)
- ChatGPT Chat/Work sessions (ChatGPT Codex only supported)
- Windows and Linux: Orbit is macOS only
- Starting or applying ChatGPT or Claude cloud tasks, and sync across machines
- Creating worktrees or branches for the sessions you start (only shifts make their own)
- Subagent threads as their own cards
- Answering questions or plans from Claude sessions started outside Orbit (answer them in that app)
- Gemini and Copilot sessions started outside Orbit
