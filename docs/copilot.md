# Copilot on Mac

Orbit runs the [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli)
on your Mac. Choose **Install** in setup or **Settings → Providers** to install it with Homebrew. If you
install it yourself, choose **Check again**. Run `copilot login` in Terminal to sign in, then retry in Orbit.
Orbit never asks for a Microsoft or GitHub token for these sessions. A Microsoft desktop sign-in
alone does not establish CLI access. Manage your account, tools and connectors in Copilot CLI.

Choose **Copilot default** to start with the model Copilot selects. After a session reports its models,
you can choose among them. An explicit Orbit model selection applies again when Orbit reopens the
session after Terminal. Copilot checks model availability when opening the session. Your CLI profile,
organization policy and plan determine access and billing.

## Interactive sessions

Start in one project folder or Scratch. Orbit uses Copilot’s **Manual** permissions. Inspect proposed
actions and answer supported questions in the thread. Use **Stop** to interrupt work. Approval decisions
in Orbit apply to one request.
If Orbit detects saved approvals that would bypass review, it asks you to check them in the CLI.
The slash menu uses supported commands reported by the live session. Put the command first in the message.
Use Terminal for other CLI commands. Copilot manages its own skills, tools and connections. Orbit does not inject
skills from other providers. A policy that disallows MCP servers can prevent Orbit session tools from appearing.

In the session terminal, the CLI uses its own permission settings. Review them before continuing. Close the terminal before continuing in Orbit.
Orbit resumes its Copilot conversations using the CLI’s local session ID and saved history. Other Copilot
conversations stay in the CLI. Orbit and the terminal take turns owning the session. Use **Fresh** for a
manual child involving Copilot. Forking is unavailable for a Copilot parent or child.

To reopen a session outside Orbit, run `copilot --resume=<id>` in Terminal with the session ID.
The CLI keeps its event log in `~/.copilot/session-state/<id>/events.jsonl`. If you set
`COPILOT_HOME`, look under that directory instead of `~/.copilot`. Orbit keeps a
[local working copy](privacy.md#removing-local-data) as well.

## Usage

The usage corner shows the percentage used on the Copilot CLI account limit closest to running out.
Hover for remaining percentages and reported resets, or open **Settings → Providers**. Orbit asks the
installed CLI for its default account’s quota. This check starts no conversation. A missing reading leaves
the meter blank. An account-wide allowance can include work from other apps.

The reply composer shows usage for the current session. Hover to see the reported input, output, cache
counts and AI credits or premium requests. Cache counts are part of input. Some totals appear only
when the CLI closes a session. Orbit leaves unknown charges blank and never converts Copilot usage to an
estimated API price. Use `/usage` in Copilot for the provider’s own breakdown. Orbit’s
[active hours](using-orbit.md#read-the-agent-hours-ratio) measure session activity separately.

## Scope and privacy

Orbit talks to the [preview Agent Client Protocol server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)
over standard input and output. Use a current CLI with Agent mode, Manual permissions and session loading.
If the CLI can't confirm safe settings, update it or check the session in Terminal. Orbit leaves the
CLI's global preferences in place.

For its launches Orbit requests `--disable-client-telemetry` and `--sync-session=off`. These options do not
disable model traffic, erase previously synced conversations or change server-side processing. Local history
stays on your Mac. [GitHub describes session storage and sync](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/session-data).

Copilot support covers interactive Mac sessions. Automated delegation, Tasks, housekeeping, Shifts,
managed agents and iPhone sessions are outside that scope. Access to work data comes from tools enabled in
Copilot CLI. Orbit has no separate Work IQ setup or Microsoft 365 integration.
