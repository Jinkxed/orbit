# Live MCP progress on Mac

When an Orbit-driven conversation is working, a long tool call can look stalled. Use the existing working line to show the most recent status that a provider reports. Keep the turn clock and the usual tool history. No setup, new tool permissions or model requests are needed.

| Source | What appears | When it ends |
| --- | --- | --- |
| [Codex app-server](https://github.com/openai/codex/pull/68972) | Tool name and the latest message matching the original thread, turn and MCP item | Item completion, including failure, or the end of the turn |
| [Claude stream](https://code.claude.com/docs/en/agent-sdk/typescript#sdktoolprogressmessage) | Tool name and elapsed seconds reported for its MCP tool use | Matching tool result or the end of the turn |

## Acceptance criteria

- Two updates to one call change one line. Identical updates do nothing. If two calls overlap, completing the displayed call reveals the most recent remaining status.
- Unknown IDs, late events and unrelated tools cannot change the status. Stopping the turn or losing the connection clears it. A resumed Codex call can report fresh progress without a second tool entry.
- Without updates, including on older CLIs, show the existing working line. Never invent a percentage, completion time or task status.
- Display a bounded line of plain text. Progress stays in memory and never enters the transcript, a prompt or a notification. No tool arguments or results are copied into it.
- Only the visible working line reads status. Updates while hidden or covered by Settings or a subagent coalesce into one read on return. No polling, board refresh or transcript reload is needed.

The scope is the Mac conversation. Outside sessions, the board, phone, Gemini and background subagent views keep their existing behavior.
