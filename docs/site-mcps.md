# Site MCPs: showing your sites on Orbit's Sites page

Any MCP server that hosts web pages can list them on Orbit's Sites page, with open, copy link, change title and
change address. Orbit has no code for any particular service: a server shows up when its tools meet the small
contract below, and the user has it installed in Claude Code (including as a claude.ai connector) or in Codex.

Orbit holds no credentials. It asks the agent CLI that has your server connected to call your tools on that CLI's own
sign-in, with no model turn: Claude Code first, Codex when only Codex has the server. Claude Code checks each call as
it would the model's own (the user's deny rules and hooks apply).

## Tools

A collection needs `list_sites`. The other two are optional; each adds an action.

| Tool | Required | Input | Result (`structuredContent`) | Adds |
|---|---|---|---|---|
| `list_sites` | yes | `{ offset?: number, limit?: number }` | `{ sites: Site[], total: number }` | the section, open, copy link |
| `update_site_title` | no | `{ id: string, title: string }` | `{ site: Site }` | Change title |
| `update_site_name` | no | `{ id: string, name: string, confirmOldLinkBreaks?: true }` | `{ site: Site }` | Change address |

**Names.** A tool matches when its name is the contract name or ends in `_` plus it, so `list_sites`,
`staff_list_sites` and `customer_list_sites` all match. The prefix names a collection: one server can offer several,
and each is its own section on the page. `update_site_title` and `update_site_name` belong to the `list_sites` with the
same prefix. A section is labeled with the `list_sites` tool's `title` when it has one, else with the server's name
(and the prefix, when the server has more than one collection).

## `Site`

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable id, at most 256 characters. Never changes, including across a change of address. |
| `title` | yes | Display title. |
| `url` | yes, may be null | The https address viewers open. Null when the site has no address right now. |
| `updatedAt` | yes | ISO 8601 time the content or settings last changed. Orbit sorts by it, newest first. |
| `name` | no | The part of the address the user can change. Change address shows only on sites that have one. |
| `mine` | no | `true` when the signed-in caller owns the site. When any site has it, the section gets a Mine / Everyone switch. |
| `owner` | no | The owner's display name, shown on sites that are not the caller's. |

Unknown fields are ignored.

## Rules

- **Structured results only.** Return `structuredContent` (and declare an `outputSchema`). Orbit never parses text. A
  result without the shape above is shown as an error for that collection, never as an empty list. A result may be
  wrapped as `{ data: <result> }`; Orbit reads `data` when present.
- **Paging.** Orbit calls `list_sites` with `offset` (and no `limit`, so you pick the page size) until it holds `total`
  sites or a page adds none. `total` is a whole number of at most 100,000, and it must not grow while Orbit pages.
- **Coverage.** `list_sites` with no arguments lists every live site the caller can see. Leave out archived or deleted
  ones.
- **Refusals** are MCP tool errors (`isError: true`) whose first text block is a sentence for the user. Orbit shows it
  where the user acted.
- **Changing an address.** Mark `update_site_name` with `destructiveHint: false` only when the old address keeps working
  (a redirect). Otherwise (the hint absent or `true`) Orbit warns that the old link stops working, needs an explicit
  confirm, and only then sends `confirmOldLinkBreaks: true`. Refuse the call without it, so an agent can't break a link
  by accident either.
