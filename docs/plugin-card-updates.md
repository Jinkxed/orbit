# Project • Native session updates for Linear

The Linear view should follow the same session activity as Home. A quiet board should do
no repeated card reads, and changing one conversation should refresh its family. Keep
existing authorization, account selection, connector reads and manual link decisions.

## Scope and delivery

1. **Session and issue identity.** Prefer Orbit's status, opening target and activity text.
   Distinguish a displayed issue key from a provider UUID. Remove duplicate badges only
   with evidence of the same issue in the same workspace. A capability lookup reports
   installation and approval state. The selected connection belongs to the plugin view.
2. **Host contract.** With the existing three Projects grants, advertise the optional
   `sessions.changes` capability at connect. Keep the initial snapshot. A single outstanding
   `waitCards` request waits for a board change, a time-based placement transition or an
   account recheck. It returns no card data. A visible view calls `cardChanges` with its last
   revision. Deliver changed families, an optional new root order (omitted roots disappear)
   and the new revision. A missed revision recovers with a full snapshot. Session references
   stay opaque. No events carry private row IDs. A covered view's pending card read waits
   for layout to show it. Disposal ends pending waits and reads.
3. **Linear adoption.** Apply patches as one model update. Coalesce bursts, pause hidden
   work and catch up on return. Keep a snapshot fallback for older hosts. Preserve fresh
   context collection, explicit composer review, per-account cache and revocation.
   Publish the compatible host before the guest.

## Acceptance

- On a quiet visible board, account checks continue without re-projecting unchanged cards.
  Count reads, changed families and deliveries with synthetic data. Include moves, removals,
  late responses, reconnect, stale revisions and hidden windows.
- Prove ticket behavior with UUID and key inputs and different workspaces. Exercise the
  plugin with preview and packaged synthetic providers and verify the public artifact.
- No new credentials, grants, provider starts for discovery, background ticket refresh,
  automatic sends or ticket writes. Keep project browsing and matching service-specific.


## Order transport inside Orbit

The trusted preload can request `{ revision, orderEdits: true }`. The main process
uses this preference for small changes and may return `orderEdit` instead of `order`.
An edit names its exact `baseRevision`, has a `remove` array of roots, and has a
`place` array of `{ root, before }` entries. Apply removals first, then insert
or move each root before the named root in array order. A null anchor appends.
A new root must have a corresponding family in `changed`. The edit contains
at most 16 operations and names only opaque roots in the activation's account.
The host may send a complete order for larger edits or when reconciling an
ambiguous board. A missed base revision returns an explicit `reset` snapshot.

The preload checks the account and revision, applies the edit atomically, and
passes the existing full `order` field to guest code. A bad base or anchor
triggers a snapshot read and a `reset` reply. No plugin changes, grants or version
pin are needed.
