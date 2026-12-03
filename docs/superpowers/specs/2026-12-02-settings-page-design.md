# Settings page

## Intent

Settings live in a 280px dropdown under the gear button: Layout, Housekeeping, two approval hook rows, For You
(three pickers), Appearance (one picker per theme level plus theme file errors), Voice (up to three pickers). It
has outgrown the dropdown. Chad asked for its own page with navigation.

## Goals

- Settings is a page in the content area, like For You or the board, with a section nav down its left.
- Each section shows on its own, so a growing section does not push the others off screen.
- Every existing control keeps its behavior, storage key and error handling; only where it renders changes.

## Non-goals

- New settings, search across settings, a separate settings window.
- Cmd+, (listed as a follow-up, not built here).

## Approaches

1. **Page in the content area with VerticalTabs nav (picked).** Settings covers `<main>` while the view under it stays
   mounted and hidden. The design system's `VerticalTabs`, already used by Orbit's left rail, is the nav. The tab
   strip stays put, so the rest of the app is one click away. Keeping the view mounted keeps an unsent composer
   draft, live voice and the view's scroll, as the old dropdown did; replacing the view (a stored `View` kind) loses
   all three.
2. Full-screen overlay (Radix dialog) with its own nav. Blocks the app while open and keeps the "it's a popup"
   feel the request is moving away from.
3. Separate Electron BrowserWindow. Real macOS preferences feel, but a second renderer, IPC for every setting
   change, and window management for a single-user app: overengineered here.

## Design

- Settings is Shell state, not a stored view: `ui.selected` keeps the view under it, and a restart opens that view.
  The view stays laid out but unseen (`visibility: hidden`) under Settings' own scroll layer; no strip or pinned tab
  is lit while Settings shows.
- Output that lands while Settings covers a goal or thread is not marked seen until Back (a `Covered` context).
- An action's error (a tab that would not close) shows on Settings too.
- Gear button (`Settings`) stays in the tab strip controls and toggles the page; `aria-pressed` reflects it. Any
  change of view (a new goal, a search hit, the tab under it closing) leaves Settings, as does picking the tab, pin or
  hit for the view already under it. Back and Escape hand focus back to the gear.
- Page: a ghost `Back` button (ThreadView's pattern) over the `Settings` title; below it the
  `VerticalTabs` nav (`aria-label="Settings sections"`) and the selected section's panel (`role="tabpanel"`).
  Escape not taken by an open control or a dialog goes back. Back uncovers the view Settings was opened from, as it
  was.
- Every section stays mounted, the others hidden, so a pick still being applied keeps its row and its error.
- Under 600px of page width (a small window with the left rail) the nav stacks above the section.
- Sections: **General** (Layout, New sessions, Housekeeping), **Approvals** (Claude, Codex), **For You**, **Appearance**, **Voice**.
  The section components drop their own small title and hairline (the page heading names the section) and keep
  their `role="group"` names.
- Rows keep label left, control right, at a readable measure; clean white ground, no cards (global 3.2).

## Left to the builder

Exact spacing (reuse the board/For You measure tokens), the title's type variant, which section shows first
(General).
