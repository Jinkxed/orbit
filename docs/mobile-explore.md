# Mobile Home search and session details

Search from Home to find a session title, project name, or text from an eligible session’s recorded messages. Project results open the project’s eligible sessions. Message results open the session and show the matching message in History. The phone follows empty search batches automatically and shows no matches only after the Mac finishes searching. Macs that predate search fall back to filtering the current Home page.

The session toolbar opens **History**, **Activity**, and **Files**.

- History opens on the latest page, or on a message selected from search. **Earlier** and **Later** move through the recording. Long messages span pages. **Latest messages** returns to the end.
- Activity shows the session’s current state and recent recorded turn events, tools, progress headlines, and project-relative file changes. It refreshes every five seconds while the tab is visible and also supports manual refresh.
- Files shows recorded references, fenced code and diff blocks, and small embedded PNG or JPEG images. Open a preview to read the recorded content. A file-change reference shows its name when the recording has no preview bytes.

## Scope and access

This uses the paired Home grant and the same current eligibility as Home and thread reads. Both new actions require interactive mobile access on the Mac. Eligibility is checked for every request, including pages and previews. The push integration can call `mobileSummary(deps)` for eligible card IDs and their states without titles, project names, or message text.

History and search cover user and assistant messages in Orbit’s event recording. Provider-only history, unrecorded tool output, and attachments stored as paths are outside the scope. Files is a view of recorded content and references. It never opens a local file, follows a symlink, loads a URL, or runs a Git command. It omits references outside the session’s project. Recorded prose is presented with common local path forms removed. Code and diff previews show up to 8,000 UTF-16 units with a shortened-preview label. Embedded images are bounded in bytes and decoded dimensions. Preview discovery scans the first 160,000 UTF-16 units of each recorded assistant message and keeps up to 16 previews or references per event.

For a session started from reviewed plugin context, the conversation, History and search show the authored prompt. Orbit leaves out the reference material it appended for the provider. This also applies to older recordings. A banner quoted in the saved prompt stays visible. Assistant replies can still discuss the reference material. The provider receives the original input.

## Wire protocol

A conversation read with `trackTranscript` returns an opaque `transcriptDigest` and a `messageKeys` entry for each displayed message. A phone holding that exact window can return the digest on its next read. When the Mac replies with `transcriptUnchanged`, keep those rows and apply the current controls, tickets and status. Drop the validator when changing sessions or losing the local window. Peers without this extension exchange full pages.

The existing authenticated request and response envelopes carry these reads. The request is capped at 8 KiB. The full UTF-8 response, including both levels of JSON escaping, is bounded at 64,000 bytes.

| Action | Fields | Payload in `explore` |
| --- | --- | --- |
| `search` | `text` (up to 256 UTF-16 units), optional `project` and `generation` | `items` of kind `project`, `session`, or `message`, and optional `next` |
| `explore` | `session`, `text: history`, optional `generation` | Chronological `items` on this page and optional `next` for earlier text |
| `explore` | `session`, `text: activity` | Current `state` and recent `items` |
| `explore` | `session`, `text: files`, optional `generation` | `items` with optional `previewID` and optional `next` |
| `explore` | `session`, `text: preview`, `generation: previewID` | `preview` with kind, title, content, and optional truncation flag |

Responses use `status: ok` for a JSON payload in `explore`. `locked` indicates that interactive access is off. `unavailable` indicates that the card or preview cannot be opened. `stale` indicates that the page or artifact token is stale or belongs to a different request. Use returned tokens as opaque values. Search continuation is tied to the query, project, and eligible session set. An empty search result with `next` means the phone should continue, including polling the same cursor while the Mac worker is still reading it. An empty result without `next` means the search is finished. The worker uses a read-only SQLite connection and walks up to 1,024 event keys per batch in rowid order. It reads message bodies only for eligible sessions and stops after 18 matches or a text budget of two million UTF-16 units, checked between complete messages. This keeps database reads and text matching off the Mac main thread without truncating individual messages or creating a second on-disk index. Message anchors and preview IDs are tied to the card, so they expire when its identity changes. All these tokens expire when the Mac restarts. The phone ignores late replies after a newer request, cancellation, navigation, or a change to its authenticated connection.

## Acceptance

- Search for a rare term beyond several batches and for a term absent from the recording. Confirm that search continues without taps, reports no matches only when it finishes, and still lets the Mac respond to other requests.
- Search for an older message and open its result. History shows the match. Page earlier and later, then return to the latest messages. Repeat with a session omitted from the current Home page.
- Open details for a working side session. Let it record a tool and a file change. Confirm Activity updates and that the parent’s tool calls do not appear in the child’s view.
- Preview a named fenced code block, a recorded diff, and an embedded image. Confirm a reported file change with a symlink is a reference only.
- Disable interactive access and refresh to see the locked state. Archive a card and refresh or reopen it to verify the unavailable state. Change the search query or project during a read and verify that a late response cannot replace the current results. On an older Mac, verify the current Home page still filters by title or project.
- Focused host checks run with `node --run test -- tests/main/mobile/explore.test.ts --maxWorkers=1`. `ExploreReadTests.swift` is a standalone runner enabled with `EXPLORE_TESTS` for out-of-order, invalidated, cancelled, locked, and legacy replies.
