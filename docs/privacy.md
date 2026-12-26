# Privacy and security

Orbit runs on your Mac. It has no hosted account service, analytics or crash reporting.
Your tools, enabled integrations and paired devices can send data over the network.

## Conversations and accounts

- Sign in with Claude Code, Codex, Gemini (Antigravity) or GitHub Copilot CLI. The tool you choose sends your request, attachments and any context it reads to its provider. A handoff can pass work to another provider. Review each provider’s access and retention settings.
- [Copilot](copilot.md) manages its own account and connections. Orbit asks the CLI to disable client telemetry and session sync for its launches. GitHub still processes requests. Orbit sets up no Microsoft 365 access.
- If you select OpenRouter through Codex, OpenRouter and its model providers process requests. A key saved in Settings goes into the macOS Keychain. Orbit can also use a key from your shell.
- Orbit checks visible providers’ account limits at startup, periodically while visible and after turns. Usage can include other apps. Orbit also reads available models. Set `ORBIT_USAGE=0` to stop automatic usage and model reads.

## Access and background work

Agents can read or change files and contact services within their permissions. Review the project folder, provider and permissions before sending work. Copilot requests manual approvals. A Shift uses a separate worktree when a Git commit is available. Otherwise the task can edit the selected folder directly.

Housekeeping uses your selected provider for titles and waiting checks. Passive Linear checks use Claude while housekeeping is enabled. **Manage automatically** allows sessions to create, update, comment on, complete and delete tickets and share conversation content with the project’s confirmed tracker. The provider still checks access. [Review ticket permissions](using-orbit.md#set-ticket-permissions).

[Orbit plugins](using-orbit.md#manage-plugins) have separate approvals. Approved reads through Codex or supported Claude connections send queries and arguments to the connected service. Orbit checks GitHub for application and plugin updates. Installed plugins, including disabled ones, are checked when due on opening the window and every six hours while visible.

Scheduled agents use the connections enabled in their provider. Hiding a calendar in [Plan](plan.md) changes what you see. Pause Calendar Agent in Agents to stop future reads. Restrict sensitive calendars at the provider.

Other optional features can contact your git remote, site hosts, ChatGPT Sites, ChatGPT dot, cloud agents and remote control services. Mac dictation uses on-device recognition. Live Codex voice sends audio to OpenAI. See [the hosts named by the app](../tests/main/contactedHosts.ts) for network details.

## Connections and timing

| Service | What is sent or requested | When |
| --- | --- | --- |
| GitHub releases | github.com/section4-ed/orbit | At launch, every four hours, when you bring Orbit to the front (at most every ten minutes), and when you check or restart to update |
| Plugin releases | api.github.com, release-assets.githubusercontent.com and objects.githubusercontent.com. GitHub receives the repository, tag and asset requests. Private releases use your GitHub CLI login. | When you check, install or update a plugin. Orbit also checks installed plugins, including disabled ones, when the window opens and every six hours while visible. Checks due while hidden wait until you return. |
| Plugin connector reads | Through Codex or a managed Claude.ai connector, the connected service receives approved queries and their arguments. Settings shows which reads a plugin can request. Orbit checks the connected account and scope before running them. | When an approved plugin reads data or Orbit verifies a reference or draft |
| Codex Cloud | through codex cloud list | When you open or refresh the Agents tab |
| Orbit for iPhone | Tailcat’s relay directory and public relays help your paired iPhone reach this Mac. Session traffic is encrypted between the devices. The relay can see network addresses and timing. | When you start pairing and while the Mac has a paired phone, including after restart. Revoke access from Orbit’s menu bar icon. |
| Claude Remote Control and Codex remote control | through claude and codex app-server; Anthropic or OpenAI keeps those sessions' conversations on its servers so its phone app can show and answer them | Only while Settings › Providers › Phone is on for that agent (it starts off), for the sessions Orbit runs |
| ChatGPT Sites | through codex app-server and Codex's Sites connector | When you open or refresh the Sites tab |
| ChatGPT dot messaging | chatgpt.com/backend-api finds your dot, reads its conversation, and sends what you write to it, the files you attach and your answers to its confirmations. Update batches include only the titles of sessions that need you or are done and the text of new agent tasks. | Only while the ChatGPT dot is on in Settings › Experimental, using your Codex sign-in. The dot is on unless you turn it off, so with Codex signed in Orbit asks whether your account has a dot at launch, when the Codex sign-in changes, when you turn the dot on, when ChatGPT says the dot's conversation changed, on its own after an error (after 30 seconds, then twice as long each time, up to 10 minutes), and when you click Check again in Settings › Providers or Try again beside the dot |
| ChatGPT dot briefing | ChatGPT receives the exact previewed message with source links for up to six selected items. It can include recent top-level session titles, status and the latest user and assistant excerpts when available, plus titles and dates for open personal tasks you added yourself. | Only when you choose Send in the Tasks briefing for a connected dot. The message goes to the dot’s existing conversation independently of the update batches in Settings › Experimental. |
| ChatGPT dot live updates | ws.chatgpt.com: a socket that says when the dot's conversation changes or the dot is typing. Orbit sends it a connect that sets your account's presence to background, a subscription to ChatGPT's messaging topic, and keep-alive pings. Events for your other ChatGPT conversations reach Orbit too; it drops them unread | Only while the ChatGPT dot is on in Settings › Experimental, using your Codex sign-in, once your dot is found |
| ChatGPT dot tasks | codex-cloud-backend.chatgpt.com: reads the status of tasks the dot starts; Orbit sends only their ids | Only while the ChatGPT dot is on in Settings › Experimental, using your Codex sign-in, while a task the dot started is still running |
| Your site-hosting MCP servers | through claude (mcp_call) or codex app-server | When you open or refresh the Sites tab, and when you change a site's title or address there |
| Your git remote | through git push --delete | When worktree cleanup removes a branch whose same-named remote branch is already merged into the remote's default branch |
| Apple | through macOS, which downloads its on-device speech model | The first time you dictate |
| OpenAI realtime voice | Orbit's window sends your microphone over WebRTC; codex app-server sets up the call | Only during a live voice conversation in a Codex session |
| Your plans' usage | Through Claude Code's /usage, Codex's rate-limit read, agy usage, and the Copilot CLI's quota query for its default account. These checks run no model. | When Orbit starts, then every five minutes while it is in view (and on coming back into view after that long), 30 seconds after a turn ends, and when you show an agent or check again; for the agents shown. ORBIT_USAGE=0 turns it off, along with the daily read of each agent's model list. |
| OpenRouter spend | openrouter.ai/api/v1/key: reads what your OpenRouter key has spent and its limit; Orbit sends only the key | Only with an OpenRouter key: when you open or refresh OpenRouter in Settings › Providers, and when you save or remove a key, never at launch or on a timer. ORBIT_USAGE=0 stops all but the check of a key you save. |
| Agent installers | Homebrew for GitHub Copilot CLI, claude.ai/install.sh for Claude Code, antigravity.google/cli/install.sh for Antigravity's agy, and the ChatGPT app (Codex's home) from persistent.oaistatic.com; each installer then downloads its CLI from wherever its maker serves it | Only when you press Install for an agent, in onboarding or Settings › Providers |


## Privacy on iPhone

Pair only with a Mac you control. Orbit exchanges messages, selected files, project and task details and your actions between the two devices. Traffic is encrypted between them. [Tailscale’s Tailcat relay](https://tailscale.com/tailcat) helps establish connections and can carry encrypted traffic. Relay operators can see network addresses, public connection identifiers and timing and retain metadata logs.

The Mac can send messages, attachments and project context to Anthropic, OpenAI, Google or OpenRouter and its model providers. Delegation can involve multiple providers. Turn off **Allow sharing with AI services** on the phone to prevent future sends from that device. Existing schedules and earlier sends remain in place. Manage provider copies through each provider’s own controls.

The camera scans the pairing code. Local network access helps reach the Mac, and device authentication unlocks access. Dictation uses the microphone and on-device speech recognition. Manage permissions in iOS Settings.

The phone keeps pairing credentials in Keychain and stores drafts, preferences and alert history locally. With Mac controls enabled, optional notifications and Live Activities can check status in the background and show information on the Lock Screen. iOS schedules background refresh. Disable both under **Notifications & Live Activity** to stop background checks.

Save unsent work before choosing **Forget Mac**. It clears the local pairing, drafts, pending delivery checks and alert history. It clears notifications and ends Live Activities. Check the Mac before retrying an unconfirmed start or send. On the Mac, choose **Settings → Mobile → Revoke access** to block a lost or replaced phone and clear its mobile delivery receipts. Mac session history and files remain. [Pairing and recovery](using-orbit.md#connect-an-iphone).

## Removing local data

Orbit stores a working copy of messages, tasks and settings in its local database. The CLI keeps its own history. Mac session history and referenced attachments have no automatic expiry. Orbit can remove known unused attachments older than 90 days at launch.

Stop active work and quit Orbit. In Finder, choose Go → Go to Folder and open `~/Library/Application Support/Orbit`. The **Data** folder (or your configured `ORBIT_HOME`) holds the database, attachments, Scratch files and Shift worktrees. Before removing it, copy out files you need from `scratch` and preserve uncommitted changes under `shifts/work`. Moving the folder to the Trash bypasses Orbit’s normal cleanup. The separate **Local Storage** folder holds Plan snapshots, private notes and other preferences. Back up anything you need before removing it. Other projects, provider histories, Keychain items and backups may retain separate copies.

[Report a security issue privately](../SECURITY.md#reporting-a-vulnerability).
