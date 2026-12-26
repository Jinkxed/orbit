# Linked work

The local store keeps one relationship between two canonical Orbit addresses. Either endpoint can list the
other. Both directions share the source recorded when the relationship was added. Unlinking dismisses the
relationship and leaves both objects in place. A replay or automatic match keeps a dismissal in place.
A person can restore the relationship by explicitly linking the pair again.

Each lookup seeks the active rows in two endpoint indexes. Edge rows hold addresses, source and dismissal.
Current titles, availability and access come from the endpoint's own resolver. If an endpoint disappears,
its address remains attached to the relationship. A resolver can return an unavailable result without
revealing details or matching another object by name.

## Local object identity

Tasks, agents, groups, meetings, shifts and reminders use their stable local keys as IDs when those keys
match the Orbit address alphabet. The `local_<uuid>` namespace is reserved for generated IDs. If a local
key has that form, the store assigns it a separate ID. Composite keys such as namespaced groups, and all
Site and Project keys, receive opaque IDs. The registry keeps the exact key in the local database and
reuses the same ID after a restart. In particular, a Site key can contain its provider URL without
including that URL in an Orbit address. Keep the external URL action separate.

Pass a stable key to `objectUrl`. Renaming or moving an object preserves its address as long as the key
stays the same. `objectKey` is a host-side identity lookup. Resolve the decoded key through the owning
store with the caller's current access. Unknown opaque IDs stay unresolved. A Project adapter can encode
its adapter identity, verified account or workspace, and stable record ID as a tuple for registration.
Its resolver owns record liveness and permissions. The link store works without a Projects integration.

## Reviewed agent associations

The desktop host uses `linkWork` with `manual` for a person’s link action. A host agent workflow uses
`linkReviewedWork` with policy callbacks supplied by the host. The callbacks check whether the current
caller can already read both endpoints and whether the same caller is allowed to associate that exact
pair. The `agent` source records provenance. It grants no read, write, execution or navigation authority.

An automatic match needs a previously reviewed rule and permission to associate the matched pair within
the caller's existing scope. An uncertain match stays a proposal until the user reviews the exact pair.
At apply time, check the originating run, current source and account, and approval revision. Honor
refusals and revocations before reading or storing anything on behalf of the caller. Scope checks use
current trusted host state and run synchronously with the store call. Apply the same checks on replay.
The edge's uniqueness makes an accepted retry idempotent.

Use `reviewedLinkedWork` for scoped reads. It checks the requested object before querying and filters
each neighbor through current read policy before returning its address or provenance. Link navigation
checks the destination again, using its own resolver. Raw lookups and local keys stay inside the host.
This store adds no agent tool, connector or provider permission. Any future exposure follows Orbit's
[plugin host checklist](plugin-architecture.md) for activation, account binding, projection and replay.

## Native links and relationships

Open **Linked work** from a session header or an item. The panel groups results by type. Follow a
result to open it in its own view. Use **Copy Orbit Link** for the local address. A Site's separate
**Copy link** action still copies its web address.

Paste an Orbit link into a message, or use Markdown to give it a label. The composer shows a
preview below the text. You can still edit, copy and send the original address. In conversation,
the icon identifies the destination and the label opens it. Hover to see the address. Previewing a
link leaves the relationship store unchanged.

### 1. Reliable addresses

Home, Plan and the Mac menu use one card-to-address conversion. A pending run receives a session
address only when it gets a native ID. Opening a link or a search result honors the agent editor's
unsaved changes. A dismissed session can still open by its explicit link. Projects remain reserved
until an owner can verify and open them.

When a provider replaces a session ID and the old conversation is gone, move stored pairs in the
same transaction. Retain the destination's source on collision, suppress a pair dismissed on either
side and drop self-links. If the old conversation still opens, leave its links alone. This does
not rewrite pasted text or private drafts.

### 2. Discover existing work

| From | Follow the relationship to | Source of truth |
| --- | --- | --- |
| Task | Creating session and latest sent session | Task source and dispatch |
| Reminder | Source session and optional task | Pending reminder |
| Agent | Bound session and retained dispatched attempts | Managed run history |
| Shift | Lead and delegated worker sessions | Shift items |
| Site | Publishing session or last editing session where known | Local site metadata |

Lookups work in both directions. Read these facts on demand from current records. Keep one result
per destination with each applicable label. The unlink control removes only explicit links. It
cannot cancel a reminder, erase history, change group membership or revoke a task assignment.
The next time the panel opens it reflects the owner's current data. A removed object can still
appear as unavailable for an explicit pair, which can be unlinked. Add a manual link to retain
a relationship after a task is reassigned. A Codex account change invalidates the cached ChatGPT
site list and its edit relationships until the next refresh. Saved titles remain available offline
on restart. ChatGPT edit relationships require a successful Sites refresh in the current launch.

### 3. Connect workflows

* In a session header, review exact Orbit addresses found in the latest finished assistant reply.
  Choose a result to add it manually. These suggestions use only the loaded message, never perform
  an agent operation and never automatically create or restore an association.
* In Plan, draft a follow-up from a commitment. The composer retains the originating meeting even
  when the action starts from Focus or the end of the day. Clear the link checkbox to opt out.
  Wait for the new session's native address before attaching it.
* Find a session by title in Inbox. Associating a private reply draft with a meeting
  does not publish its content. Use **Link reply session** to create a separate, bidirectional
  relationship. Delivery still requires its own checks.

### Acceptance checks

Use synthetic data. Verify both directions from each owner, merged labels and independent unlink,
dismissal across ID replacement, blocked or missing destinations, cancellation of an editor exit,
and draft opt-out before a late session ID. Count indexed queries and reads on open and verify
that idle cards and hidden meetings do no additional work. Test exact URL preservation in Markdown,
Search and the native copy menu. Review the desktop layout with a temporary profile.
