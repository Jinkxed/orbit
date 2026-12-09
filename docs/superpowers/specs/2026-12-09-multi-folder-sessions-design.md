# Extra folders per session, one shared composer (TOOL-377)

## Intent

Chad works across repositories in one session: an Orbit session that also reads and edits `~/Documents/github/section`,
say. Today a session has exactly one folder; the only way to reach another is to type its path and approve each read.
This adds extra folders to a session, chosen from the prompt box, handed to each provider through its own mechanism.

Chad also wants one prompt box. Board and the thread view already share `SessionComposer`; Tasks has an ad-hoc
one-line `TellBox` and a separate folder picker in `SendDialog`. After this change every view's prompt box is
`SessionComposer`, so anything added to it (folders now, whatever comes next) reaches all three views at once.

## Goals

- A session has one main folder plus zero or more extra folders.
- Add a folder from the composer's `+` menu ("Add folder": recent folders and "Choose folder..."), on start and
  mid-session. Remove one from its chip. A change takes effect on the session's next message.
- The `@` menu lists files from every folder of the session. Files in the main folder insert as today (relative);
  files in an extra folder insert as absolute paths.
- Extra folders show as removable chips in the composer, and as "+N" after the folder name on the board card and in
  the thread header, with the full paths on hover.
- Claude, Codex and Gemini (agy) all get the extra folders natively at start, resume and the next turn.
- Tasks: `TellBox` is replaced by `SessionComposer` in a new "tell" mode. Folders added in the Tasks box are the
  default extra folders for sessions `SendDialog` starts. `SendDialog` uses the same shared folder control.

## Non-goals

- The Tasks session gets no tools (decided: it stays `tools: 'none'`). Folders in the Tasks box never reach it.
- No new provider. The dot (ChatGPT) has no folder, so no folder control shows for it.
- No change to worktrees: extra folders are never turned into worktrees, and the worktree badge and git chip follow
  the main folder only.
- No `/add-dir`-style slash command: the `+` menu is the one way in.

## Anti-goals

- A second prompt box anywhere. A new view that needs one uses `SessionComposer`.
- A folder that looks added but is not: if a provider cannot take a folder change for a running session, Orbit
  relaunches that session's process with it on the next message rather than showing a chip the agent ignores.
- Broad grants: the home folder, `/`, or anything `tooBroad` (approvals/protocol.ts) refuses is refused here too.

## Approaches

- **A. One composer, a mode per view (chosen by Chad).** `SessionComposer` gains a `tell` mode beside `start` and
  `reply`. `TellBox` is deleted. One shared folder control serves the composer and `SendDialog`.
  `SessionComposer.tsx` (36k today) is split by mode into files under `composer/`, behind the one exported component.
- B. A headless `useComposer` core that each view lays out. Rejected: it re-creates per-view boxes and lets them drift.
- C. A `packages/composer` workspace package. Rejected: one consumer, so the boundary costs effort and buys nothing.

## Decided

### Data

- `runs.extra_folders TEXT` (a JSON array of absolute paths, default none), added through `ADDED_RUN_COLUMNS`
  (`store/db.ts`) and `schema.sql`. `Run.extraFolders: string[]` (empty when none).
- `task_groups.extra_folders TEXT`, the same shape: a group's extra folders, saved from `SendDialog` like its folder.
- Setting `tasks.extraFolders`: the Tasks box's chips. `SendDialog` starts a group with no extra folders of its own on
  these.
- `NewSession.extraFolders?: string[]`, `SendRequest.extraFolders: string[]`.
- One validator in main (`src/main/extraFolders.ts`, used at every entry; the renderer only shows its refusals):
  each folder absolute, resolved through symlinks (`realpath`) before every other check, existing, a directory, not
  the main folder, not inside or containing the main folder or another entry, not `tooBroad`, not
  `isProtectedFolder` (protectedPaths.ts: `~/.ssh`, `~/.claude`, `~/.codex`, `.git` and the rest, as side sessions
  refuse them, read from inside an agent worktree such as `repo/.claude/worktrees/x` as side sessions read it), not
  starting with `-`; duplicates dropped; at most `EXTRA_FOLDERS_MAX` (8). *(Builder check; my call,
  following the side-session precedent.)*
- A saved extra folder that is gone or no longer passes at launch, resume or send refuses that send with an error
  naming the folder ("Extra folder ~/x is gone: remove it to send"), and its chip shows as missing with its remove
  button. Never dropped quietly. *(Builder check; my call: no silent fallbacks.)*
- New IPC `orbit:sessions:setExtraFolders(ref, folders)`: validates, writes the run row, and marks the provider's live
  process as needing the change (below). Outside sessions get the control once Orbit runs them (filed into a run).
  It refuses, with copy saying where the session is held and what to do, while the session's next message would go
  to a process Orbit did not launch with the new list: Orbit's terminal holds a Claude or agy session, a live Claude
  process outside Orbit holds the session the run was filed from, or the Codex app holds the thread. The composer
  shows the refusal and keeps the chips as they were. *(Chad's ruling: refuse.)*

### Providers

`configFor(run)` (supervisor.ts) adds `RunConfig.extraFolders`. Every launch, resume and send already goes through it,
so the next message always carries the current list.

- **Claude:** `--add-dir` per extra folder beside the skills folder (`claude/args.ts`). The folders join
  `KeptClaudeChild`, `KEPT_CHILD_FIELDS` and the keeper's argument rebuild (`keeper/keeper.ts`) and are checked in
  `argsRefusal`. A live child launched with a different list is stale (the existing `launchStale` path), so the next
  send relaunches it with the new flags once the current turn is done.
- **Codex:** `runtimeWorkspaceRoots: [main, ...extras]` on `thread/start`, `thread/fork` and `thread/resume`, and on
  `turn/start` when the list changed since the thread's last turn (the field applies "for this turn and subsequent
  turns"). A live probe must confirm `workspace-write` lets Codex write in every root; if it does not, also send
  `sandboxPolicy: {type: 'workspaceWrite', writableRoots: extras, ...}` on `turn/start`.
- **Gemini (agy):** `additionalDirectories: [skillsDir, ...extras]` in `sessionParams` (session/new, fork, resume), and
  `--add-dir` per folder on the terminal launch. A live probe checks whether agy applies a changed list on resume of
  a live session; if not, a list change marks the session's process stale and the next send restarts it.
- **Terminal panel:** Claude and agy handoff launches pass the same folders; Codex `--remote` follows the thread.
- **Removal takes the folder out of the session's workspace**, on every provider, from the next message. Claude and
  agy get it from the relaunch. That bounds access on Codex (a real sandbox), on agy, and on Claude in prompting mode.
  Under `auto` and `full`, Claude can reach folders outside its workspace by design (`--add-dir` is not a fence there:
  the Task 11 live check saw it write into a removed folder and a never-added one with no request), so for Claude a
  removal takes the folder out of its workspace and bounds access only in prompting mode. *(Chad's ruling: accept the
  limit.)*
  For Codex, the live probe also removes a root and checks the next turn can no longer write there; if
  `runtimeWorkspaceRoots` on `turn/start` does not narrow a live thread, a removal restarts the thread's process and
  resumes it with the new roots (the agy fallback). *(Builder check; my call: the mirror of "looks added but is not".)*
- **Agent-started side sessions** (`start_side_session`) do not inherit extra folders, and may not be placed in one:
  the side-session fence (`childFolder`, sessionTools/tools.ts) stays on the parent's main folder. Only the `+` child
  under a card, which Chad starts himself, inherits them. *(Builder check; my call: keeps the fence as it is.)*

### Composer

- `SessionComposer` remains the one export, with modes `start`, `reply` and `tell`. Internally: a shared box (text,
  `@` and `/` menus, attachments, history, voice, send and stop) plus one file per mode for its own row of controls.
- The `+` button becomes a menu: "Attach files" (today's behavior) and "Add folder" (recent folders and "Choose
  folder...", reusing `FolderPicker`'s menu rows and `folderLabels`). Adding or removing a folder shows the chip at
  once; in `reply` mode it calls `setExtraFolders`, in `start` mode it holds the list until the start, in `tell` mode
  it saves `tasks.extraFolders`.
- Chips sit in the row under the text with the other controls, using the design system's removable tag, named by
  `folderName` with the path as the title.
- Child sessions under a card start with the parent's extra folders; Fork copies them.
- **`tell` mode** (Tasks): the box talks to the Tasks session as `TellBox` did, including its reply line, busy and
  error states, and the paused line. It offers what the Tasks session can use: text, voice dictation and image
  attachments (passed through `runner.tell` to the adapter as on any send). No model or permission picker, no `/`, `!` or `@`
  (the Tasks session cannot read files, so file paths would mislead it). Its folder chips are `tasks.extraFolders`.
- `SendDialog` replaces its own folder picker with the shared folder control (main folder plus extra folders), so a
  group's sends start with both.

### `@` menu

`orbit:files:list` resolves every folder of the target (`resolveCommandTarget` returns them; a `{provider, folder}`
start target carries `extraFolders`). It lists each folder with `listFolderFiles`, keeps one `FILE_LIST_MAX` across
all of them (the main folder first), ORs `truncated`, and returns main-folder files relative and extra-folder files
absolute. Each row's description names its folder.

### Display

- Board card foot (`board/SessionCard.tsx:272`): `orbit +1`, title listing every folder.
- Thread header (`thread/ThreadView.tsx:710`): the same.
- Search: extra folders are not indexed (unchanged search behavior).

## Left to the builder

- File names and layout of the composer split, and the shared folder control's name.
- The exact chip styling within the design system (no new colors; reuse the composer's existing control sizes).
- How the stale check compares lists (order-insensitive).
- The `turn/start` change detection for Codex (compare with the list the thread last ran with, held in memory).
- Whether the AppearancePreview's static prompt box renders the real `SessionComposer` (only if cheap; it is a preview,
  not a view).

## Verification

- Unit: the validator; `buildClaudeArgs` with extras; the kept-child field round trip; Codex params on start, resume
  and changed-list turn; agy `sessionParams`; file listing across folders with the shared cap; `sendGroup` with
  extras; the run row's JSON column.
- Component: each mode renders the `+` menu, chips add and remove, `@` rows from an extra folder insert absolute
  paths, `tell` mode replaces `TellBox`'s behavior (reply line, error keeps text).
- Live (`pnpm test:live`, temp folders): each provider reads a file in an extra folder at start, and after a folder is
  added mid-session, reads one on the next message; Codex writes one.
- UI: fixture preview screenshots of all three views with chips.
