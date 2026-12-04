# Search bar for cards and sessions

Approved by Chad 2026-12-02 (all four recommendations taken). A small change: one search, inline in the second tab
row, finding board sessions as well as everything the old Command K search found.

## Why

Board sessions (outside sessions and goal-less runs) could not be searched at all, and older ones leave the board
after 30 days with no way back. Chad wants one easy place to find any card or session.

## Decisions (Chad's)

1. A session matches on its title, first message and folder. Transcript text is out of scope (a separate project
   with its own index over ~6 GB of Claude and Codex logs).
2. One search for everything: sessions, plus the goal, decision, file and run results the old search had. The
   centred Command K dialog and the magnifier button in the top strip go away; Command K focuses the new field.
3. Results drop down under the field from any view. Clicking a result or pressing Enter opens it: a session opens
   its thread, the other kinds open as before.
4. The second row (pinned tabs, and a thread's session tabs) now always shows, with the field at its far right.

## Approaches considered

- Session matching in main (add sessions to the SQLite search index) vs. in the renderer. The renderer already holds
  every tracked session (on and off the board) in memory, so matching there is instant and adds no index triggers.
  Chosen: renderer. Goal results still come from main's index.
- Dropdown inside the scrolling tab row vs. beside it. The row scrolls sideways (`overflow-x: auto`), which would clip
  the dropdown, so the field sits in its own slot outside the scroller. Chosen: own slot.

## Design

- `src/shared/sessionSearch.ts`: `indexSessions(rows)` lowercases each session's title, first message, folder and
  worktree folder once per change to the sessions; `matchSessions(index, query, limit)` keeps sessions holding every
  whitespace-separated word as a case-insensitive substring. Sessions whose title holds every word rank first; within
  each band, most recently active first. Capped at 20 shown (my call; the list is a picker, and refining the query
  reaches the rest).
- `src/renderer/search/Search.tsx` becomes `SearchBar`: the design-system search field with a DropdownMenu of results
  under it. A "Sessions" group comes first (host mark, title, folder, how long ago), then the goal groups as before.
  Arrows and Enter act on the results listed for the text now in the field (see Settled in review); an IME key is not
  a choice; markup renders as text. Escape clears the field, then blurs it. Picking a result clears the field and
  blurs it.
- `PinnedRow` always renders; the tabs scroll in their own area and the search slot sits at the right.
- `App`: Command K focuses the field (still waiting while another dialog is open). `GoalTabs` loses `onSearch`.

## Settled in review

- Results use the design system's DropdownMenu, DropdownMenuList and MenuOption (fits itself to the window).
- Sessions match the text as typed, without waiting for the goal index; goal results join when the index answers
  for that text. An older text's goal results stay drawn meanwhile but cannot be chosen. Focusing the field asks the
  index again, so a goal made since is found.
- The highlighted result is held by key, so a list re-sorting as sessions work never changes what Enter opens.
- First-message matching reads the whole message, not the 500-character preview: rows carry `fullFirstMessage` when
  it says more (cut preview, or a replied session whose step instruction is its title), capped at 16,000 characters
  for search so a pasted log is not shipped on every board change. Measured 2026-12-02: 44 tracked sessions, 20 over
  500 characters, 78 KB of first messages in all.
- A pasted `/Users/<name>/...` path also matches its `~/...` form; the path as typed still matches.

## Changed since (TOOL-37, 2026-12-03)

Session matching moved to main, the approach not chosen above. Board rows no longer carry `fullFirstMessage`, and
`src/shared/sessionSearch.ts` is gone:

- Tracked sessions have a search index of their own (`session_search_rows`, `session_search_index` and
  `session_search_fts` in `src/main/store/schema.sql`), apart from the goal index so goal results rank as they did.
  One row per outside session awaiting filing and per goal-less run holds its title, its first message (16,000
  characters at most, Claude's slash-command wrapper tags taken out) and its folder as shown. Triggers keep it current,
  and `ensureSessionIndex` refills it at launch whenever the view's definition differs from the one it was filled from.
- `orbit:search` answers `{ sessions, hits }`. `src/main/outside/sessionSearch.ts` ranks the sessions as before
  (title matches first, then the most recently active, 20 at most) and names, places and dates each hit as its board
  row does (`sessionHit` in `src/shared/outside.ts`).
- Session results now arrive with the goal results instead of as typed, and a failed search shows no sessions.
- A pasted absolute path matches as `~/...` only under the real home folder, no longer under any `/Users/<name>`.

## Out of scope

Transcript content search; filtering the board's cards in place.

Linear: Orbit is Chad's personal local-only repo with no Linear team, so no tickets.
