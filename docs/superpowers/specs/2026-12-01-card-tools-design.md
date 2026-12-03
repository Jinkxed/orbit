# Board card tools: pin and group

Chad, 2026-12-01. As the board fills with sessions, Chad needs to organize it himself: pin a card so it stays in reach, and group sessions by function or reason (drag one session card onto another; the group gets a label).

## Decisions (Chad)

1. **A group is one stacked card**, sitting in the column of its most pressing member (Needs you > Working > Recent · Idle > Previous), the same lift side sessions already use. Its members are listed inside, each with its own status.
2. **A pinned card sits at the top of whatever column its status puts it in**, and never ages off the board (a pinned session older than 30 days stays in Previous work). Columns stay status-driven; pin changes order within a column, not which column.
4. **A pinned card is also a tab, in a second row of navigation** (Chad, 2026-12-02: the top navigation stays Board, For You and goals, untouched by pins). The row sits under the top strip in every view whenever something is pinned, styled like the thread view's session tabs; in a thread, the pinned tabs come first, then a divider and the card's sessions (a pinned card whose sessions are on screen is not shown twice). Pinned tabs are ordered by when they were pinned, and Chad can reorder them (drag, or Move left/right in the tab menu). A pinned session's tab opens its thread; a pinned goal's tab opens the goal (its top tab stays where it is); Unpin in the tab menu removes it. A pinned group's tab opens the board scrolled to the group's card, briefly highlighted, unless a member needs Chad, in which case it opens that session's thread.
5. **Clicking work that needs Chad opens the session that needs him** (Chad, 2026-12-01): a card, group card or pinned tab whose "Waiting on you in X" names a side session or member opens X's thread, not the parent's. This changes the existing side-session card, which opened the parent.
3. **Groups hold session cards only.** Goals can be pinned, not grouped. Turning a group into a goal is out.

## Behavior

- Dragging a session card onto another ungrouped session card makes a group of the two. The new group's label is the shared folder name when both share a folder, else "New group", and opens in an inline field so Chad can type over it (Enter or blur saves, Escape keeps the default).
- Dragging a session card onto a group card adds it. Dragging a member onto another session or group moves it.
- Dragging a member out onto a column's empty space removes it from its group; each member row also has a Remove from group icon. A group left with fewer than two members dissolves. The group card has an Ungroup icon that dissolves it outright.
- Clicking the group's label renames it.
- Pin is an icon on every goal, session and group card; members inside a group carry no pin (the group's pin covers them). Pinned cards sort first in their column, newest activity first among themselves.
- A group card shows: its label, member count, a status icon for its lifted placement, "Waiting on you in X" when a member needs Chad, and its members as compact rows (status icon, title opening the thread, age, open-in-app arrow, done check, remove). The rows can be folded.
- A group with no member on the board does not show; it returns when a member does.
- The host filter applies to members: a group shows when any member matches, listing only matching members.

## Model (my calls)

- A card's stable key: a session is `provider:nativeRef` (sessionRefKey), so an outside session continued in Orbit keeps its group and pin when it becomes a goal-less run; a run with no native ref yet is `run:<id>`, migrated to its ref key when the ref is set. Goals are `goal:<id>`, groups `group:<id>`.
- SQLite: `board_groups(id, label, created_at, dissolved_at)` (dissolved groups are soft deleted) and `board_cards(card_key, group_id, pinned_at)`.
- IPC `board.*` (layout, group, join, leave, rename, ungroup, pin), broadcasting `{ kind: 'board' }`.
- Placement stays pure in `src/shared` (`arrangeBoard`), tested without the UI.

## Out of scope (follow-ups)

- A keyboard path to group (drag only for now; remove, rename, ungroup and pin are buttons).
- Reordering cards by hand, colors on groups, a group filter, promoting a group to a goal.
