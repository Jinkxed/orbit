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
   stay opaque. No events carry private row IDs. Disposal ends pending waits.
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
