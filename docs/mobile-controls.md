# Control a working session from Orbit Home

Enable interactive control on the Mac before using these actions on a paired iPhone. Orbit Home offers controls on eligible sessions driven by this Mac, and each action applies to the turn or request you reviewed. Existing single-session pairing, ordinary replies, and one-time Bash approvals keep their existing behavior.

- **Change model or effort.** Tap the model above the message field. Choose a model or effort to use from the next message onward, including a waiting follow-up. Changing settings won’t interrupt the running turn. Orbit offers compatible models from the same provider and route, with the session’s existing project and permissions.
- **Queue a follow-up.** Write text or tap **+** to add photos or files while a session is working, then tap the composer send button. Update Orbit on both devices for queued attachments and model selection. Orbit holds one phone follow-up per session in memory and attempts delivery after that turn finishes normally. Stop, a replacement turn, loss of access, or a 30-minute expiry drops the follow-up. A Mac restart also drops anything still waiting. Orbit reports queueing and delivery separately. Use Recover follow-up draft to copy a dropped message, including when its original card has disappeared. A dropped follow-up returns to an empty session draft. If it contains attachments, you can also copy it to an empty Home draft.
- **Send now.** When Orbit can verify an active Codex turn and the Mac has a strict native steer operation, the same composer offers Send now as you type. The provider must confirm the expected turn. This action is text-only and never starts a follow-up turn when the original ends.
- **Stop a turn.** Review the confirmation and authenticate to stop a specific Codex or Gemini turn. Orbit checks the turn and permission again at dispatch. Use the Mac for Claude, active Codex goals, and other cases where the phone cannot target a specific turn.
- **Review a permission or question.** The phone shows the exact bounded input for supported approval types and offers Allow once or Deny when the provider can honor that decision. It shows the choices and typed-answer fields supported by a current question. The phone asks for device authentication before sending a decision or answers.

The existing pairing, run ownership, folder and permission checks continue to apply. Orbit verifies the request generation or turn on the Mac and reserves each operation ID before dispatch. If the connection drops, check the receipt. Orbit keeps an uncertain delivery reserved and asks you to review the Mac before continuing. Unsupported or oversized prompts, simultaneous requests, and secret questions remain on the Mac. Expanded approvals cover Claude Read, Edit and Write, Codex commands and known file changes, and Gemini tool requests with a reviewable command for Allow once. Expanded questions cover Claude and Codex.

You can tap Send while the phone is refreshing. Orbit checks the destination and draft again before sending. If either changed, review the draft and send it again. If the Mac is still starting a session or passing a reply to the provider, the phone can check delivery using the same request ID. Wait for confirmation before starting another copy.

## Acceptance

- Start or reply during a refresh. Change the draft, session, foreground state or grant before the write. Verify the new content survives and the old request cannot reach another session.
- Hold the provider acknowledgement. Check delivery over the same connection, then reconnect and check again. Verify a single provider call. Restart the Mac before acknowledgement and check that an uncertain receipt cannot send again.
- Check a queued follow-up on its open thread and from another screen. The open thread may return its own receipt with a refresh. Confirm separate receipt checks still work with older peers and after leaving the thread.

- With the Mac option off, or on a single-session pairing, verify that new controls and decisions are unavailable and the existing reply and Bash approval flows still work.
- Queue a message in an active session. Verify that it arrives once after normal completion. Repeat with Stop, a replacement turn, disablement and revocation. Archive or move the original card while a follow-up is queued and verify that its authenticated receipt and draft recovery remain available from Home.
- With a supported active Codex turn, send text into the current turn. Replace that turn before the native RPC writes and verify that nothing reaches the new turn. Verify that providers without a strict steer operation offer queueing only.
- Cancel Stop, replace the turn before confirming, then confirm Stop on the current turn. Verify no interrupt for the first two attempts and one interrupt for a repeated operation ID.
- Review a supported approval and a multi-question request on the phone. Check VoiceOver and accessibility text sizes, exact scope, available decisions, and complete answers. Redeliver the same provider request and verify that the older confirmation is refused and late resolution leaves the replacement visible.
- Disconnect after dispatching a write. On reconnect, verify receipt lookup and confirm that an unknown outcome is never silently sent again.

## Mac integration

The encrypted pairing stores consent for session controls. Orbit offers steering only when the owning adapter recognizes the exact active thread and turn. The adapter rechecks authorization just before writing. It uses the normal prompt delivery path to suppress the provider echo. Orbit records the message only on a matching acknowledgement and reserves the receipt if delivery is uncertain.
