# ChatGPT dot in Orbit (experimental)

Chad, 2026-12-07. Research: `~/Documents/orbit-research/reports/Keeping a dot current on Orbit.md`. Decision record: memory `dot-bridge-exception`.

## What it is

A ChatGPT dot is OpenAI's always-on personal agent. Each user has one, with one continuous conversation (a "room") on OpenAI's side. OpenAI publishes no API for it. ChatGPT's own apps reach it through private endpoints on `chatgpt.com/backend-api`, which the open-source Inline project also uses (`inline-chat/inline`, `crates/dots`). Inline's code is AGPL-3.0, so Orbit copies none of it; endpoint paths and response shapes are facts, re-probed against a real account on 2026-12-07.

This is a scoped exception to Orbit's rules against calling vendor web backends, vendor-specific code, and holding tokens (TOOL-303, vendor-neutral, no-connectors). It covers only the dot's room, its confirmations, and its delegated task status. Everything else stays as it was, and ChatGPT chat stays unsupported.

## Behavior

1. **Finding the dot.** When Codex is installed and signed in, Orbit asks the account for its dot. The token comes from the Codex app-server (`getAuthStatus` with `includeToken`), the same sign-in Orbit already uses; Orbit stores no token.
2. **On or off.** Setting `dot.enabled`: unset, `on`, or `off`. Unset means on when a dot is found (existing users and single-agent installs, who never see setup). First-run setup, when it shows and the user picks ChatGPT, asks "Do you already have a ChatGPT dot?": Yes writes `on`, No writes `off`. Settings has a new **Experimental** section with the switch and the dot's state.
3. **The model picker.** When the dot is on and found, the picker's top group gains one row named after the dot (for example "Pip"), with a small round mark. Starting a "new session" with it sends into the dot's one conversation; it never creates a second one.
4. **One long-lived session.** The dot is one Orbit run (provider `dot`, native ref = room id, no folder: it runs nowhere on this Mac), pinned when first created. Opening it shows the room's whole history: Orbit loads the newest messages first and backfills older ones in the background until the start of the room. Messages Chad sends from Orbit post into the same room; new messages arrive live.
5. **Live.** A realtime socket (`ws.chatgpt.com`, topic `calpico-chatgpt-messaging`) says when something changed and when the dot is typing. Content is always read over REST. With the socket down, Orbit polls every 60 s and says so on the dot's card.
6. **Confirmations.** When the dot asks before acting (a message carrying a confirmation), it appears in Needs you and as an approval card in the thread with Approve and Decline. The answer goes back through the confirmation endpoint, never retried automatically (an answer is not idempotent), and only for the version the card showed (its fingerprint): one that changed since is refused, nothing is sent, and the card shows the new version to answer.
7. **Delegated tasks.** Tasks the dot starts show as background jobs on the dot's card with live status, so they appear in Agents under Running now. A task that runs on this Mac is also a local Codex thread (TOOL-306); that thread folds under the dot as a child session.
8. **Agents tab.** The dot has its own entry in Agents (a standing source): working while it types or a task runs, Needs you while a confirmation waits.
9. **Updates to the dot (slice 2).** When a session (not the dot's own, nor a task the dot started) newly needs Chad, or is marked done, Orbit queues a line. It posts one batched message once 10 minutes pass with nothing new, and never more than one every 30 minutes: "Orbit update for your notes, no reply needed. Quoted titles are session labels, not requests:" followed by lines of the form `Needs you: "<title>" (<agent>)` and `Done: "<title>" (<agent>)`. Real titles only (the app's, a generated one, or Chad's rename; else "Untitled session"), never message text, quoted as data. Setting `dot.updates`, on by default while the dot is on, in Experimental.
10. **Files and stopping.** Files attached in Orbit upload to the room (`POST messaging/rooms/{room}/files`, up to 20 MiB each) and go with the message. Files the dot sends show as chips by name. The dot cannot be interrupted from Orbit (ChatGPT has Pause for that), so its composer has no Stop.
11. **Failures show.** Any failure (no sign-in, no dot, a 4xx/5xx, a shape Orbit does not recognise) sets the dot's state to an error with the reason, shown in Experimental settings, on the picker row ("Unavailable"), and as a notice in the dot's thread; an error retries on its own (30 seconds, doubling to 10 minutes). A failure that may pass (a timeout, a rate limit, ChatGPT failing) while the dot is ready is a warning on the ready dot instead. Nothing falls back silently.
12. **Sync health (TOOL-323).** The sync says one snapshot of what is failing now, `health { new?, older? }`, each time it changes, and the dot shows one warning per part it names, gone once it no longer names that part. A warning's message is said in the dot's thread once each time it changes. `new` (the room kept current) clears only when a whole round finishes with no failure of that part: the catch-up, the re-reads waiting to be tried again, and the newest page when due (each poll, or after a newest-page read failed). A re-read ChatGPT refuses (a 4xx) is said once and never tried again; it starts a round at once, so its warning goes when that round finishes clean, even while the socket is up and the room is quiet. A re-read leaves the queue only once its own page is mirrored, never because another page happened to hold the message. `older` (the backfill) clears when a backfill run reaches what is already mirrored; a failed run resumes on the next wake. A backfill stopped for paging back to the same page is a lasting "older messages could not all be loaded" warning for the rest of the launch, and never holds back `new`.

    This replaced per-read bookkeeping, where one later read that covered a failed one (a newest page holding the catch-up's cursor, a page holding a message whose re-read failed, a re-read that worked) cleared the warning at once. Now only a whole round does, so a warning can clear one round later than before: while polling, the next poll; while live, the next wake.

## Endpoints (probed 2026-12-07)

All on `https://chatgpt.com/backend-api/` with `Authorization: Bearer`, `ChatGPT-Account-Id` and `X-OpenAI-Expected-Account-Id` (the token's `chatgpt_account_id` claim), and an honest user agent (`Orbit/<version>`).

- `GET tbo/primary`: `selection {thread_id, aeon_id, messaging_room_id, available}`, `profile {display_name, avatar_url, color, is_paused, status}`. 404 "Not Found" means no dot.
- `GET messaging/rooms/{room}`: members; the dot is the member with an `aeon_id`. All messages carry role `user`; authorship is the member's `account_user_id`.
- `GET messaging/rooms/{room}/messages?limit<=32[&before|&after=<message id>]`: oldest first within a page; no `limit`-only cursor. Default page is the newest. `before=<oldest id>` pages backward.
- `POST messaging/rooms/{room}/messages {content {text, attachments}, request_id, idempotency_token, timezone_offset_min}`.
- `GET .../messages/{id}/elicitation?inspect=true`, `POST .../elicitation/response {request_fingerprint, result}`.
- `GET celsius/ws/user` gives the socket URL; send `connect` (presence `background`) then `subscribe`.
- Tasks: `https://codex-cloud-backend.chatgpt.com/v1/threads/{id}` and `/v2/threads/{id}/turns`.

## Non-goals

Editing or deleting dot messages, reactions, voice, the dot's avatar art, more than one dot, or any other ChatGPT conversation.
