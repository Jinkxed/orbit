# Orbit for iPhone

## Install

Install [Orbit for iPhone from the App Store](https://apps.apple.com/us/app/orbit-ai-workspace/id6849366180) on iOS 17 or later. Use the latest Orbit release on an Apple silicon Mac running macOS 26 or later. Keep your Mac awake, connected and running Orbit. No Orbit account is required. If you use App Store version 1.0.1, follow the controls your build shows. This guide also covers newer source builds. Some features require support on both devices and additional access from the Mac. For development signing, see [Build and run](#build-and-run).

## Connect to Orbit Home

Choose **Settings → Mobile → Pair iPhone** on the Mac, or **Orbit for iPhone → Pair iPhone with Orbit Home** in the menu bar. Review the access summary and choose **Show QR code**. Open Orbit on the iPhone and tap **Scan QR code**. Enter the six digits shown on the phone on your Mac, choose **Allow access**, then unlock Orbit on the iPhone. Keep both codes private.

Home shows eligible active and recent single-folder Auto sessions started in Orbit with Claude, Codex and Gemini, including ones started after pairing. Scroll near the bottom to load more sessions. Tap **Retry loading sessions** if a load fails. Tap a card to read recent messages and reply while idle. Side sessions appear in an expandable list on their parent’s card once both have loaded. Tap the stack count to open or close the list. Tap a colored count to filter by requests, working sessions or new output. Tap that count again or the stack chevron to collapse the filtered list. **Review** opens the priority side session without answering its request. **Question** means a question is open. **Follow-up** means Orbit thinks the last reply calls for action. Drafts and replies needing a delivery check stay visible when their rows are hidden. Update Orbit on your Mac for provider names, live turn times and new output counts. Tap a side session to open its own conversation. Until its parent loads, a side session stays visible as a compact row. Siblings share a list when Orbit can identify their parent. Named group membership is shown separately.

To start a session, tap the bar at the bottom of the board. The project, model, effort and Auto permissions appear above it. Long project and model names wrap above the message field. Scroll the options if the keyboard leaves little space. You can choose Scratch or an eligible recent project. Orbit uses your Mac’s default model when available. Tap the up arrow to start, or close the options with the down chevron when the draft is empty. Agents can act automatically under Auto permissions. With standard access, only supported one-time Claude Bash requests can be answered from the phone. Review other requests on the Mac.

With standard access, tap **Search** in the bottom row to search Home by title, project, group or status. Search loads more sessions automatically and shows matches as they arrive. Matching side sessions appear with the list open. Searching for an eligible parent’s title also finds its side sessions. Tap **Close search** or **Home** to clear the filter. The bottom row reappears when you dismiss the keyboard. Tap a section heading to collapse it. Pull down to refresh. From a conversation, tap **Latest** to catch up after scrolling back. Swipe left or right across the conversation to return to the cards. Code blocks and tables still scroll sideways. Board drafts stay in the bar across refreshes and when you return from a conversation. When a draft has a message or attachments, tap the trash button by its options to discard it. A start awaiting a delivery check keeps its recovery controls.

### Linear tickets

Update Orbit on both devices to see linked Linear tickets on Home, on side sessions and in conversations. Tap a ticket ID to open the issue in Linear. For several tickets, tap the progress badge and choose an ID. You can also search Home by ticket ID. For unusually large batches, the badge counts every issue and the menu tells you how many more are available on the Mac.

### Sharing with AI services

Before the first send to an agent, Orbit explains what the configured AI services on your Mac can receive. Choose **Allow**, then repeat the action after reviewing the current session. **Not now** keeps the draft and leaves browsing available. Change this permission under **Settings → Privacy** on iPhone. Turning it off does not recall messages, stop work already sent to the Mac or affect the Mac’s scheduled runs.

### Pinned sessions

On **Home**, touch and hold the **Home** tab and choose **Show pinned sessions** to find pinned sessions, including side sessions, across all pages. Tap **Pinned** in the bottom bar to return to all sessions. Update Orbit on your Mac if the filter is missing.

To change pins on iPhone, enable controls on the Mac as described below. Tap the pin beside a card to pin or unpin it on both devices. A group pin applies to its desktop group. Expand a card to pin an individual side session. Changes from the Mac appear on refresh. Pull down to check immediately.

### Finish or reopen a session

Use versions on both devices that support finishing sessions and enable controls on the Mac. For an older pairing, choose **Enable Work** if offered. Tap the checkmark at the top of a conversation, beside a session on **Home** or **Pinned**, or in **Session details**. Confirm the change. When your Mac confirms completion, the conversation closes and a **Done** checkmark appears on Home. For a parent, **Parent only** leaves its side sessions open. **Mark all done** also includes the available open side sessions shown in the confirmation.

Marking a session done also completes its open linked checks. Running turns keep working. New activity brings a session back to the board. Find a completed session in **Previous work**, **Pinned** or **Search** and tap the filled checkmark to reopen it before replying. Reopening restores the checks closed by that mark.

### Edit a long draft

The composer grows to half the screen on the fifth line, including wrapped lines. It uses less space when the keyboard or controls need room. Swipe down inside the draft to read earlier text. Tap the down chevron to hide the keyboard and collapse the draft to one line. Tap the draft to expand it again.

### Dictate a draft

Tap the microphone on Home, in a conversation or in Work → Tasks. Grant Speech Recognition and microphone access when prompted, then tap the microphone again to start. Tap **Stop recording** to review your words. Choose **Use text** to append them to your draft or **Cancel dictation** to discard them. Edit the message and tap the arrow when ready.

Orbit requires on-device recognition for your current language. If unavailable, you can still type. Orbit sends the edited message to your Mac when you submit it. The recording stays on the phone.

### Listen to a reply

Dismiss the keyboard and tap **Play assistant reply** on a message. Pause, resume or stop from the conversation header. Orbit reads the reply as it was when you tapped, skipping code blocks and tool output. Leaving the conversation or starting dictation stops playback. When VoiceOver is running, use its reading controls.

### Additional Home features

With compatible builds, choose **Settings → Mobile → Enable controls** on the Mac and review the access change. If you enabled controls on an earlier version, choose **Enable Work** to review the additional access. Your existing pairing works. Choose **Disable controls** to return to standard access.

- [Active sessions and approvals](../../../docs/mobile-controls.md) — Tap the model above the message field to change model or effort. Queue one follow-up with the arrow, including photos or files. Where supported, type a message and tap **Send now** to steer the running turn. Check the target before stopping a turn or answering a request.
- [History, Activity and Files](../../../docs/mobile-explore.md) — Tap the list icon in a conversation. Use Home search to open sessions, projects or older messages beyond the current page.
- [Updates](../../../docs/mobile-updates.md) — Choose **Settings → Notifications & Live Activity**. Enable Smart Notifications or a Live Activity independently. iOS chooses when to refresh in the background. No push setup is required.

### Agents and Work

With controls enabled on supported builds, tap **Work** for Tasks and Shifts. When the separate **Agents** tab is available, tap it for saved agents. The Mac supplies the data and checks access again when you make a change.

- **Tasks** shows open tasks. Type or dictate a task and tap the arrow to save it. **Mark done** closes it on the Mac. **Prepare session** puts the task text in an empty Home composer so you can review the project and message before sending. This leaves the task open and does not attach the new conversation to it.
- **Shifts** shows the six latest runs and up to four items per run, including check results and available summaries. Open the full brief on your Mac.
- **Agents** groups up to twelve saved agents by **Needs you**, **Running**, **Ran this week** and **Idle**. Use the filter beside the heading to focus on one group. Tap **History** to see up to three recent attempts and their linked sessions. The weekly group counts handoffs and completed runs in that history since Monday on your phone. Update the Mac app so open questions and approvals appear in **Needs you**. For an eligible agent approved on your Mac, tap **Run now**, review the project, model and permissions, then confirm. Edit instructions, approvals and schedules on your Mac.

Tap **Open session** to continue a linked conversation that’s available on the phone. If delivery is uncertain, check it before submitting again.

### Appearance and attachments

Open **Settings** in the bottom row on Home or use the gear in a conversation or on the connection screen. Choose **Color theme** to set any of the 16 built-in themes just for this iPhone, or choose **Follow Mac** to sync your Mac’s active colors when Home or a conversation refreshes. Before connecting or with an older Mac build, Follow Mac uses Default dark. **Settings** also shows the connection status and has **Forget Mac** for a saved pairing.

In a reply, queued follow-up or new session, tap **+** to choose Photos (including screenshots), Files or Paste. The iOS paste control accepts images and file URLs. Use the remove button on a preview to take it out of the draft. You can send attachments on their own. A message can carry up to 10 attachments and 10 MB total, with up to 5 MB per inline image. Both the iPhone app and Mac gateway need the attachment-capable build.

If a start is unconfirmed, tap **Check delivery**. Orbit opens the new conversation when the Mac confirms it. **Retry same request** appears when the Mac has no receipt and the original options are still valid. If the Mac cannot determine the outcome, check Home on the Mac before choosing **I checked the Mac. Edit draft**. Pending request IDs and drafts on the phone last while the app remains open. The Mac keeps receipts across restarts. The phone authenticates after backgrounding and before a decision.

## Reconnect or replace a pairing

Orbit can try the saved pairing automatically at launch and when you return to the app. Unlock if prompted. If it stays offline or your build requires a manual connection, check that the Mac is awake and online, then tap **Reconnect**. If it loses the saved pairing, choose **Settings → Mobile → Revoke access** on the Mac to remove the old grant before pairing again. If the phone still shows a saved Mac, use **Settings → Forget Mac** on the phone before scanning the new code. Follow the same steps to move between Home and a pairing limited to one eligible Claude session.

Revocation ends the old phone’s reads and writes, including after restart. It clears the Mac’s mobile delivery receipts and pending start records. Session history and project files stay on the Mac. Check the Mac for any unconfirmed send or start before submitting it again. **Forget Mac** clears the pairing, local drafts and pending delivery state on the phone. Use **Revoke access** on the Mac to end access at the host.

The Mac saves the grant encrypted with Electron safeStorage. The phone stores its credential in the device Keychain. Orbit restores the saved grant when it reopens and retries if the helper stops on its own, waiting progressively longer between attempts, up to five minutes.

[Tailcat](https://github.com/tailscale/tailcat) uses public relays for discovery and fallback over the internet, including cellular. These relays are rate limited and best effort. Session traffic is end-to-end encrypted. The relay can see endpoint addresses and timing. Pairing requires no public port. Optional status updates rely on iOS background checks. The simulated trial below uses a separate test relay.

## Simulated trial

The two standalone Mac windows and the version 1 test QR use a separate pilot. The windows use a temporary Orbit database and simulated provider. Use only test text. Closing either local window or revoking on the Mac ends the trial. On iPhone, forgetting the Mac deletes the local credential. Use **Revoke access** on the Mac to end access at the host.

A saved test pairing offers **Scan QR code** on launch. Scan a live code from Orbit and confirm on the Mac to replace the test connection. Canceling the scan or entering an invalid code keeps the test pairing. If the first read is interrupted after approval, **Finish pairing** retries the saved candidate after unlocking. Tap **Reconnect to test session** to return to a running trial, or use **Settings → Forget Mac** to remove the test pairing.

## Build and run

These steps are for development and testing. Run `pnpm build:mobile` before launching a source-built Mac app that needs pairing. Packaged Mac releases include the mobile helpers.

The production iPhone sources live in [`native/ios`](../../../native/ios). Put app code and its asset catalog in `App`, Live Activity extension code in `Widget`, and code compiled by both targets in `Shared`. The Xcode template, build settings, and bundle metadata live beside those directories. Edit these tracked files and stage a fresh project to pick up the changes.

Staging copies `App` to the app's synchronized `Sources` group, `Widget` to the extension's synchronized `Widget` group, and `Shared` into both. It also supplies the pinned Tailcat library and Swift bindings, generated desktop themes, shared icon artwork, and license notices. The Mac pilot Swift fixtures live in [`fixtures`](fixtures) and the standalone Swift tests live here.

On Apple Silicon use Xcode 26 or later with its iPhone SDK, Node 24 (24.15.0 or later), installed repo dependencies and a Go installation that supports toolchain selection. The script uses Go 1.27.5 by default, verifies [Tailcat v0.8.0](https://github.com/tailscale/tailcat/tree/v0.8.0), stages an independent iPhone project and checks the unsigned Release build. Use a fresh build directory each time.

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
export MOBILE_BUILD="$(mktemp -d)"
bash tests/main/mobile/build.sh "$MOBILE_BUILD"
node tests/main/mobile/bundle.mjs
node "$MOBILE_BUILD/demo.mjs" --device
```

On one Mac, Core Image decodes the generated QR. A private pipe carries those bytes to the phone window. Enter the six digits from that window on the Mac. Send a plain message and choose Allow once or Deny. No real commands run. The original one-window demonstration remains available by omitting `--device`.

## Stage for an archive

Use `--stage-only` to prepare the iPhone project without building or running the Mac pilot or invoking Xcode to build the app.

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
export MOBILE_BUILD="$(mktemp -d)"
bash tests/main/mobile/build.sh --stage-only "$MOBILE_BUILD"
```

Open `$MOBILE_BUILD/iPhone/OrbitMobile.xcodeproj` and use the shared **OrbitMobile** scheme. Run uses Debug and Archive uses Release. In the generated project, set the signing team for both the app and its Live Activity extension. For an App Store archive, use the current team that owns the App Store Connect record. For a command-line archive, pass `DEVELOPMENT_TEAM`, `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` as Xcode build-setting overrides. Both bundles inherit the same version and build number from `iPhone/Config/Project.xcconfig`, which also contains the local defaults.

The app declares `ITSAppUsesNonExemptEncryption` as false in its Info.plist. Recheck that declaration whenever encryption, linked libraries or distribution territories change. Verify the Boolean in the exported app before uploading.

Use the maintainer’s iOS release workflow to validate and upload the archive, optionally test the build through TestFlight, and submit it for review in App Store Connect. The automatic GitHub release workflow distributes the Mac app separately.

If the signing team changes, verify the signed app and extension use the expected team and test an upgrade from the previous distributed build. A change to the app identifier prefix can leave the legacy Keychain pairing unreadable, even when the bundle ID stays the same. If pairing is lost after updating or moving from a development build to the App Store build, follow [Reconnect or replace a pairing](#reconnect-or-replace-a-pairing). See [Apple’s app transfer guidance](https://developer.apple.com/help/app-store-connect/transfer-an-app/overview-of-app-transfer/).

The staged app includes the Orbit and Tailcat license notices. Its privacy manifest declares `CA92.1` for app-local preferences, `35F9.1` for Go’s monotonic in-app timing, and `3B52.1` for file type and regular-file checks on attachments selected through Files. [Apple’s required reason APIs](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype)

The Go 1.27.5 iOS library also links `stat`, `fstat`, `fstatat` and `lstat` for general file handling, resolver and hosts-file metadata checks, and Tailscale state-directory and atomic file handling. A linked symbol alone does not establish file access. In Tailcat 0.8.0, the client sets an in-memory state store (`tailcat.go`), the Swift Makefile enables cgo, and Tailscale’s DNS cache leaves Go resolver preference off on iOS (`net/dnscache/dnscache.go`). Go 1.27.5 prefers the native resolver on iOS (`net/conf.go`). Before submission, verify file access on device, including fallback paths, and review SDK manifest coverage. The attachment declaration covers only user-granted files.

## Physical iPhone trial

Open `$MOBILE_BUILD/iPhone/OrbitMobile.xcodeproj`, select your development team for both targets and run on an iOS 17+ iPhone with camera scanning support. Use the same bundle IDs and team for in-place updates of a development install. If you switch teams, use a separate test install with bundle IDs registered to that team or follow the pairing recovery steps after replacing the development copy.

For an isolated, trusted Wi-Fi test, set `ORBIT_PILOT_RELAY` to the Mac’s private IPv4 address for this invocation only. This explicitly starts a temporary DERP test fixture on that interface. Its test TLS certificate is unverified and the STUN helper binds wildcard UDP. Keep it off shared or public networks. Tailcat still encrypts the session. For cellular use the DNS name of an operator-controlled DERP node with a valid TLS certificate on TCP 443 and separate relay access controls. No public node, relay entitlement or deployment is supplied. The hostname mode disables STUN. Verify the actual route separately.

```sh
ORBIT_PILOT_RELAY="<private IPv4 or controlled DERP hostname>" node "$MOBILE_BUILD/demo.mjs" --device
```

Open Orbit on your iPhone, grant camera and local network access when requested, and scan only the QR shown by your own Mac. Never share, log or save the QR. It contains an ephemeral Tailcat pre-shared secret. A single candidate has two minutes and three code attempts. The Mac binds consent to the authenticated WireGuard key. A separate gateway only admits this key. Its address is delivered over the pairing tunnel. The iPhone keeps the address and identity in a device-only Keychain item available while unlocked. Closing the pilot destroys the host keys. Forget the previous Mac before a fresh trial.

## Checks

Run the staging membership check with `node --run test -- tests/scripts/mobileStage.test.ts`. It stages synthetic Tailcat inputs and checks that production Swift files reach the intended Xcode targets.

```sh
node --run test -- --config tests/main/mobile/config.ts
node "$MOBILE_BUILD/demo.mjs" --verify
node "$MOBILE_BUILD/demo.mjs" --device --verify
# Optional. Uses the installed Claude CLI and consumes two real turns.
ORBIT_MOBILE_LIVE=1 node --run test -- --config tests/main/mobile/config.ts
```

- Scroll several screens down Home and note the partially visible cards at both edges. Open a card near the bottom and tap **Home**. With the list unchanged, the same cards should be clipped at the same points. Repeat with a card near the top and swipe back. Check Pinned and a side session in a family taller than the screen, too. At the end of a list with several draft badges, open the last card and verify that returning keeps the bottom edge in place.
- On iPhone, check both Home and a conversation with the keyboard open. Type until the fourth line wraps onto a fifth, then delete back to four. Verify the editor expands and shrinks without losing focus. Paste 30 numbered lines, swipe back to line one and let the session refresh. Check that line one stays visible, the send button remains reachable and the down chevron hides the keyboard and collapses the draft to one line. Scroll the conversation, then tap the draft and verify all 30 lines are still there.
- Normal tests check expiry, revocation, candidate binding, retries, session scope and stale approvals. The native receipt checks cover incremental loads, refresh after board changes, search and side-session grouping across batches. They also verify that a board refresh preserves a draft and that a changed destination or attachment capability blocks the original request. The opt-in transport suite uses a temporary loopback relay and runs automatic and forced relay routes. The native windows additionally exercise QR decoding, code entry, the new gateway and reconnect. Verification mode automates consent only in a local rehearsal.
- The live test pre-enrolls the local Swift driver and authorizes one fixed follow-up in a temporary Claude session. The only permitted approval is Bash running `touch orbit-mobile.txt`. The test verifies the file appears after approval and checks revocation. The standalone test launchers never connect to a live provider.
- The simulated trial keeps its grants and receipts in memory. The real session tests also check restart, revocation in flight and the actual Claude writer. Test cellular handoff and device authentication on hardware.
