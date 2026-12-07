# Site MCPs on the Sites page: design (TOOL-89)

Parent: TOOL-87. Builds on the Sites page from TOOL-88 (Claude artifacts and ChatGPT Sites). Server-side change for
Section: TOOL-90.

**Decision (Chad, 2026-12-07): (b) and (a).** Orbit may ask an agent CLI to call an installed MCP tool on the CLI's
own sign-in (Claude Code `mcp_call`, Codex `mcpServer/tool/call`), even when no session made that call. Orbit still
holds no OAuth or tokens of its own; option (c) stays out.

**Built (TOOL-89).** Found live while building, and now in the code: Claude's first `mcp_status` comes before the
claude.ai connectors load (they arrive about 1.5s later with `commands_changed`), so detection waits for the list to
settle; and the tool-call child runs in `default` permission mode, since in the user's `auto` mode the classifier judged
an Orbit-initiated change with no context and refused it. A server that needs sign-in lists no tools, so Orbit can say
"Sign in to" only for a collection it read before. The contract for server authors is `docs/site-mcps.md`.

## What it is

Any MCP server the user has installed that hosts sites gets its own section on the Sites page, under the provider
sections TOOL-88 adds. A section shows that server's sites (title, address, last updated, whose it is) with open and
copy, plus change title and change address when the server offers them. With no such server installed, nothing
shows.

Orbit holds nothing specific to any vendor. It defines a small site contract (tool-name suffixes plus a result
shape), and a server that implements it appears. Section's Staff MCP is the first server; TOOL-90 adds the fields it
lacks, with no renames.

Out of scope: creating or publishing sites (that stays in a session, where the agent writes the page), passwords,
archiving, reclaiming a taken name, and anything a server offers beyond the contract.

## 1. Detection: which servers host sites

A server hosts sites when its tool list has a contract `list_sites` tool (section 2). Orbit asks each agent CLI for
the servers it has installed, with their tools, and reads nothing vendor-specific. What Orbit reads today, per source:

| Source | What Orbit does today | What it gives | Used here |
|---|---|---|---|
| Claude Code `mcp_status` control request | Not sent. Orbit already sends host control requests (`initialize`, `interrupt`) through `control()` in `src/main/providers/claude/adapter.ts:1707`. | Every server Claude Code would load in that folder: name, status (`connected`, `failed`, `needs-auth`, `pending`, `disabled`), scope (including `claudeai`), `serverInfo`, and each tool's name, description, `annotations` and `_meta` (SDK types, `McpServerStatus`). | **Yes**, for Claude. |
| Claude Code `system/init` event (`mcp_servers`, `tools`) | Not read. The init handler (`adapter.ts:1764-1784`) keeps only terminal slash commands and fast-mode state. | Server names and statuses, and tool names, for a session that is already running. No annotations, no schemas, and only once a turn starts. | No. `mcp_status` gives a superset on demand. |
| Codex `mcpServerStatus/list` | Called by `src/main/providers/codex/lockdown.ts:42-43` with `detail: 'toolsAndAuthOnly'`, keeping only server names (plugins and `codex_apps` filtered out at line 46) to turn servers off for tool-less runs. Cached by config.toml mtime and size (75-94). | Per server: `tools` (full MCP `Tool`, with `inputSchema`, `outputSchema`, `annotations`), `authStatus`, `runtimeStatus`, `serverInfo`, `httpOrigin` (generated types, codex-cli 0.173.0-alpha.4.1). | **Yes**, for Codex. Same call, and the tools it already fetches are kept instead of dropped. |
| Config files (`~/.claude.json`, `.mcp.json`, `~/.codex/config.toml`) | Never parsed for servers. `~/.claude.json` is never read; config.toml is only stat'd as a cache stamp (`lockdown.ts:53-66`) and read for hook trust (`hooks/codexHooks.ts:100-107`). | Names and transports only. No tools, so they can't show whether a server hosts sites, and they lack claude.ai connectors. | No. Parsing them would copy each CLI's merge rules and still miss connectors. |
| claude.ai connectors | Recognized only in housekeeping, from `claude mcp list` output (`src/main/housekeeping/claude.ts:36-43`), which has health but no tools. | Through `mcp_status` they arrive like any other server (scope `claudeai`, config type `claudeai-proxy`), tools included. They load only under a claude.ai subscription login, and not with `--strict-mcp-config` or `ENABLE_CLAUDEAI_MCP_SERVERS=false` (code.claude.com/docs/en/mcp). | **Yes**, through Claude's `mcp_status`. |

- **Where Orbit asks.** Both CLIs are asked from Orbit's scratch folder, the way the usage reads and `codex cloud list`
  already run (`src/main/usage/fetch.ts`, `src/main/standing/codexCloud.ts`). That covers user-scope servers and
  connectors. A server configured only inside one project (`.mcp.json` or local scope) is not seen; a site host is
  account-wide by nature, so v1 leaves that out.
- **The same server in both CLIs.** One section, keyed by the server's `serverInfo.name` plus the tool prefix. The
  CLI that has it connected makes the calls, Claude when both do, and the header says which ("through Codex"). A
  collection that neither can reach shows why; nothing stale stands in for it.
- **When it runs.** When the Sites page opens and on its refresh, and at most every 5 minutes while it stays open
  (`STANDING_REFRESH_AFTER_MS`, the Agents tab's interval). `ORBIT_USAGE=0`-style switches are not needed: nothing runs
  unless the page is open.

## 2. The contract

Version 1. A collection conforms when it has `list_sites`. The other two tools are optional; each adds an action.

| Tool | Required | Input | Result (`structuredContent`) | Adds |
|---|---|---|---|---|
| `list_sites` | yes | `{ offset?: number, limit?: number }` | `{ sites: Site[], total: number }` | the section, open, copy |
| `update_site_title` | no | `{ id: string, title: string }` | `{ site: Site }` | **Change title** |
| `update_site_name` | no | `{ id: string, name: string, confirmOldLinkBreaks?: true }` | `{ site: Site }` | **Change address** |

### Names: a suffix, and the prefix is the collection

A tool matches when its name is the contract name or ends in `_` plus it: `list_sites`, `staff_list_sites` and
`customer_list_sites` all match. Servers namespace their tools on purpose: an agent sees every server's tools in one
flat list, and one vendor may ship several servers (Section will run a staff MCP and a customer MCP side by side) whose
bare names would collide. The agent CLI's own namespace (`mcp__<server>__` in Claude) is stripped first.

The prefix (`staff`, `customer`, or none) names a **collection**. `update_site_title` and `update_site_name` count only
with the same prefix as the `list_sites` they belong to. One server can expose several collections; each is its own
section on the page (see section 4). A collection's label is its `list_sites` tool's `title` (MCP `Tool.title`, or
`annotations.title`) when it has one, else the server's name with the prefix ("Section Staff MCP · staff"), and just
the server's name when the server has a single collection.

### `Site`

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable id. Never changes, including across a change of address. Orbit keys rows and actions on it. |
| `title` | yes | Display title. |
| `url` | yes, may be null | The https address viewers open. Null when the site has no address right now; open and copy hide. |
| `updatedAt` | yes | ISO 8601 time the content or settings last changed. The row's "Updated 2h ago" and the sort key. |
| `name` | no | The part of the address the user can change (`acme-q3-plan` in `https://acme-q3-plan.sites.example.com`). **Change address** shows only on rows that have one. |
| `mine` | no | `true` when the signed-in caller owns the site. The server decides from its own sign-in; Orbit never matches identities. |
| `owner` | no | Display name of the owner, shown on rows that are not `mine`. |

Unknown fields are ignored, so a server keeps its own (`slug`, `version`, `archived`).

### Rules

- **Structured results only.** Every contract tool returns `structuredContent` (MCP structured tool output) and
  should declare an `outputSchema`. Orbit never parses text content. A result that doesn't match the shape is an error
  for that collection ("Couldn't read Section Staff MCP: its list_sites result isn't a site list"), never a silently
  empty section. This is also what keeps an unrelated server's `list_sites` from showing junk.
- **Envelope.** A result may be wrapped as `{ data: <result> }`; Orbit reads `data` when present.
- **Paging.** Orbit asks with `offset` (and no `limit`, so the server picks its page size) and keeps paging until it
  holds `total` sites or a page comes back empty. Every site is shown; nothing is capped.
- **Coverage.** `list_sites` with no arguments lists every live site the caller can see. Archived or deleted sites
  are left out.
- **Order.** Orbit sorts by `updatedAt`, newest first. The server's order doesn't matter.
- **Mine and everyone.** When any site carries `mine`, the section shows the caller's sites with a **Mine /
  Everyone** switch (default Mine). With no `mine` anywhere, the list is taken as the caller's own and there is no
  switch.
- **Errors.** A refusal is an MCP tool error (`isError: true`) whose first text content is a sentence for the user.
  Orbit shows that sentence where the action was taken. Server-specific refusals, such as a name that is taken or can
  only be reclaimed after a warning, need no contract terms: the user reads the server's sentence and finishes in a
  session.

### When a change breaks the old link

The signal is the standard MCP annotation `destructiveHint` on `update_site_name`; the guard is one argument.

- Absent or `true` (MCP's default for a tool that isn't read-only): the old link stops working. Orbit's dialog says
  so and needs an explicit confirm, and only then sends `confirmOldLinkBreaks: true`.
- `false`: the server keeps the old link working (a redirect, say). Orbit changes the address without the warning.
- A server whose change breaks links should refuse the call without `confirmOldLinkBreaks: true`. That guards agents
  calling the tool from a session; Orbit's dialog guards people in Orbit.

`get_site` is not in the contract: both changes return the updated `Site`, so Orbit never needs to read one site. A
server keeps whatever read tools its agents need.

## 3. Whose credentials make the calls (decided: (b) and (a))

Detection is free (section 1). Listing and changing sites means calling the server's tools, and something has to hold
the sign-in. Orbit's rule is no connectors: it holds no OAuth of its own and derives external facts from what sessions
do. Four ways to make the calls:

| | (a) Codex app-server | (b) Claude Code `mcp_call` | (c) Orbit's own MCP client | (d) Session results only |
|---|---|---|---|---|
| How | `mcpServer/tool/call { threadId, server, tool, arguments }` → `{ content, structuredContent?, isError? }`. Needs a thread: an `ephemeral` one in Orbit's scratch folder. | A host control request on a Claude Code process Orbit runs in its scratch folder: `{ subtype: "mcp_call", tool: "mcp__<server>__<tool>", arguments, result_not_for_model: true, check_permissions: true }` → `{ content, structuredContent }`. No model turn. | Orbit speaks MCP over HTTP itself, with OAuth 2.1 per server (dynamic client registration, PKCE, loopback redirect, refresh tokens in the Keychain). | Read `list_sites` and update results out of session records with the existing tool-call scan (`src/main/tickets/parse.ts:291-440`), as the Agents tab does for cloud routines. |
| Whose sign-in | Codex's, for servers in `~/.codex/config.toml` (Codex runs the server's OAuth itself: `mcpServer/oauth/login`, DCR supported). | Claude Code's, for user-scope servers and **claude.ai connectors** (on the claude.ai login). | Orbit's: the user signs in to each server again, in Orbit. | Whatever session made the call. |
| Reaches Chad's Section Staff MCP today | No: it's a claude.ai connector, not in Codex. He would add it to Codex once and sign in there. | **Yes**, as installed. | Only after Orbit learns the server's URL and he signs in again. | Only after some session lists sites, and only as of then. |
| Change title / address | Yes, live. | Yes, live. | Yes, live. | No (or by starting a session to do it). |
| What breaks | Users without Codex, or with the server only in Claude. Ephemeral threads must stay out of the Codex app (the `codex:tidy` concern). | Documented only in the Agent SDK's type definitions (`SDKControlMcpCallRequest`, `@anthropic-ai/claude-agent-sdk` 0.3.337), not on the docs pages, and the SDK's `Query` doesn't expose it, so it can change without notice. Connectors exist only under a claude.ai subscription login. A Claude process at startup connects every user server (stdio ones are process starts under the endpoint agent). | Breaks the no-connectors rule. Orbit stores refresh tokens and becomes an OAuth client in a public repo. A second sign-in per server. Can't reuse claude.ai connectors at all. | Stale, often empty, read-only. |
| Precedent in Orbit | TOOL-88 already plans this call for ChatGPT Sites (`search_sites`). Orbit already calls the app-server for `mcpServerStatus/list` and `account/rateLimits/read`. | Orbit already drives Claude over stream-json and sends `initialize` and `interrupt` control requests (`adapter.ts:713`, `1049`). Usage reads already run `claude -p /usage` on the user's login. | None. | Cloud routines on the Agents tab. |

**Verified, not guessed.** (a): `codex app-server generate-ts` from codex-cli 0.173.0-alpha.4.1 into a temp folder;
`McpServerToolCallParams` requires `threadId`, `server` and `tool`. (b): the installed Claude Code 2.1.319 binary
contains the `mcp_call` handler, its description ("Invokes an MCP tool via the subprocess MCP client without a model
turn. No permission check ... unless check_permissions is set. SDK-type MCP servers ... are rejected."), the
`MCP server X requires authentication — send mcp_authenticate and retry mcp_call` error, and the capability strings
`mcp_call_result_not_for_model_v1` and `mcp_call_check_permissions_v1`, advertised "in system/init.capabilities and in
the initialize response's capabilities". `mcp_message` is not a route: it only carries messages for SDK in-process
servers. The Agent SDK's public `Query` methods (`mcpServerStatus()`, `setMcpServers()`, `reconnectMcpServer()`,
`toggleMcpServer()`) include no tool call. No live call was made: headless `claude` probes from a shell hang, so the
first build step proves it inside Orbit's own process handling.

**Recommendation: (b) and (a), and the system decides per collection.** Each collection is called through the CLI that
has its server installed and connected: Claude first, Codex when only Codex has it. Neither holds a credential in
Orbit, both call the tool directly with no model turn, and together they cover every server either CLI has, including
claude.ai connectors. (a) costs little because TOOL-88 builds the same app-server call for ChatGPT Sites. Not (c): it
is the connector Orbit's rule forbids, and it still can't see claude.ai connectors. Not (d) alone: stale and
read-only.

Strictly, (a) and (b) stretch the rule's second half: Orbit asks a CLI to make a call no session made. The CLI holds
the sign-in, so the first half (no OAuth of Orbit's own) holds. Codex Cloud on the Agents tab already works this way
(`codex cloud list` on Codex's login).

Guards for (b): send `check_permissions: true`, so a deny rule the user saved for that tool wins; feature-detect from
the initialize response, and when the CLI can't do it, the section says "Couldn't read <collection>: this Claude
Code version can't call tools for Orbit" (no silent fallback to the other CLI's stale data). A server that needs
sign-in shows "Sign in to <server>" with where: claude.ai Settings > Connectors for a connector; for a local server,
Claude's own `mcp_authenticate` or Codex's `mcpServer/oauth/login`, which run that CLI's sign-in and leave the token
with the CLI.

## 4. The section on the Sites page

One section per collection, below TOOL-88's provider sections, at the altitude of the Agents tab's rows
(`src/renderer/agents/AgentRow.tsx`).

- **Header.** The server's icon (MCP `serverInfo.icons` when given, else a neutral globe mark), the collection's
  label, the site count, and the **Mine / Everyone** switch on the right when the collection has `mine`. Freshness
  sits beside the count ("Updated just now"; "as of 4m ago" after a failed refresh keeps the last list).
- **Rows.** One line each, newest update first:
  - title;
  - the address, shown as the URL's host and path without `https://`;
  - the owner, only on rows that aren't the caller's;
  - "Updated 2h ago";
  - **Open** (the default browser) and **Copy link**, as on TOOL-88's rows;
  - a `⋯` menu with **Change title** and **Change address**, holding only the actions the collection offers (and
    Change address only on rows with a `name`). With neither, no menu.
- **Change title.** Edits in place: the title becomes a text field, Enter saves, Escape cancels. While saving, the
  row shows a spinner in place of the menu. A refusal shows the server's sentence under the row.
- **Change address.** A small dialog with a field holding the current `name`. When the URL contains `name` exactly
  once, a live preview shows the new URL beneath; otherwise none. When the change breaks the old link (section 2),
  the dialog says "The old link will stop working. Anyone who has it will need the new one." and the confirm button
  reads **Change address and break old link**, disabled until the name changes. After it succeeds, the row shows the
  new address and **Copy link** is focused, so the new link is one keystroke from shared.
- **Empty and errors.** A collection with no sites shows one line ("No sites yet"). A collection that can't be read
  shows "Couldn't read <collection>: <why>" in place of rows, the way the Agents tab reports a store it can't read.
  With no site collection installed, nothing shows.
- **No vendor code.** Nothing in the page branches on a server's name. Section's collection looks and behaves like
  any other.

How it plugs into TOOL-88: each collection is one source on the Sites page, keyed `mcp:<cli>:<server>:<prefix>`.
The renderer never holds a link or calls a tool; it asks main to list, open, copy or change by site key, and main
calls the tool through the chosen CLI. Main holds no credentials.

## What TOOL-90 needs from the Section server

No renames. The `staff_` prefix stays and is the collection; `staff_list_sites`, `staff_update_site_title` and
`staff_update_site_name` already match by suffix. What's missing:

1. **Owner on each `Site`:** `mine: boolean` from the caller's own sign-in, and `owner` (the publisher's display
   name). Today the list is company-wide with no owner field, so the Sites API has to record who published.
2. **`name` on each `Site`:** the editable part of the address, equal to today's `slug` (null when `slug` is null).
   Additive; `slug` stays.
3. **`id` accepted by the two update tools.** Today they take `slug`, and its schema refuses a uuid. Add `id` as an
   alternative input (one of `id` or `slug` required). Orbit sends `id` because it survives a change of address.
4. **Keep:** `destructiveHint: true` and the required `confirmOldLinkBreaks: true` on `staff_update_site_name`;
   results as `structuredContent` with an `outputSchema` (mcp-core already returns `structuredContent`,
   `packages/mcp-core/src/registry.ts:104`); `{ sites, total }` and `offset` paging on the list; refusals as tool
   errors with a sentence.
5. **Optional:** a `title` on `staff_list_sites` ("Staff sites") to label the collection.
6. **Check on the customer MCP**, when it ships: its site tools under `customer_` follow the same contract, and it is
   a separate server, so it shows as its own section.
