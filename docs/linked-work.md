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
