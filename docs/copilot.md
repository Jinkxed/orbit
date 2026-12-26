# Copilot on Mac

Orbit runs the [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli)
already on your Mac. In Settings → Providers, choose Install to use Homebrew, or install the CLI yourself
and choose Check again. If you need to sign in, run `copilot login` in Terminal. Change accounts and manage
your connectors in Copilot. Orbit never asks for a Microsoft or GitHub token for these sessions.

Choose **Copilot default** to start with the model Copilot selects. After a session reports its models,
you can choose among them. An explicit Orbit model selection applies again when Orbit reopens the
session after Terminal. Keep Copilot default to let the CLI manage that choice. Copilot checks model availability when opening the session. Your CLI profile,
organization policy and plan determine access and billing. Signing in to a Microsoft desktop app alone
doesn't establish CLI access.

## Interactive sessions

Start in one project folder. Follow tool activity and replies, inspect proposed actions and answer supported
questions in the thread. Use Stop to interrupt work. Approval decisions in Orbit are for one request.
If Orbit detects saved approvals that would bypass review, it asks you to check them in the CLI.
The slash menu offers supported commands reported by the live session. Use the CLI for other commands. Copilot supplies its own tools and connections.
A policy that disallows MCP servers can prevent Orbit session tools from appearing.

Use the session terminal for the CLI's interactive controls. Close the terminal before continuing in Orbit.
Orbit uses Copilot's local session ID and saved history to continue the thread. It doesn't import other
Copilot conversations or share a live terminal writer. Start a fresh child instead of forking a Copilot session.

## Usage

The usage corner shows the percentage used on the Copilot CLI account limit closest to running out.
Hover for remaining percentages and reported resets, or open **Settings → Providers**. Orbit asks the
installed CLI for its default account’s quota. This check starts no conversation. A missing reading leaves
the meter blank. An account-wide allowance can include work from other apps.

The reply composer shows usage for the current session. Hover to see the reported input, output, cache
counts and AI credits or premium requests. Cache counts are part of input. Some totals appear only
when the CLI closes a session. Orbit leaves unknown charges blank and never converts Copilot usage to an
estimated API price. Use `/usage` in Copilot for the provider’s own breakdown.

## Scope and privacy

Orbit talks to the [preview Agent Client Protocol server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)
over standard input and output. Use a current CLI with Agent mode, Manual permissions and session loading.
The protocol was checked with version 1.0.129. If the CLI can't confirm safe settings, update it or check
the session in Terminal. Orbit leaves the CLI's global preferences alone.

For its launches Orbit requests `--disable-client-telemetry` and `--sync-session=off`. These options do not
disable model traffic, erase previously synced conversations or change server-side processing. Local history
stays on your Mac. [GitHub describes session storage and sync](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/session-data).

The initial scope is interactive Mac sessions. Copilot is unavailable for automated delegation, Tasks,
housekeeping, Shifts and managed agents. Access to work data depends entirely on tools enabled in Copilot. Orbit doesn't install Work IQ,
register a Microsoft app or connect to Microsoft 365 services for these sessions.
