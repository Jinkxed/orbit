# Voice: talk to a session from its composer

Chad wants voice in Orbit that feels native in both Claude and Codex sessions, without sending him out to the ChatGPT or Claude desktop apps. Orbit owns one mic button; which engine answers depends on what the session can do.

## Decisions (Chad, 2026-12-01)

- Codex live voice uses protocol v3 only: it has the most voices.
- Sessions without live voice (Claude, and anyone without a ChatGPT login) get turn-taking on the Mac's own speech, with no paid third-party realtime service.
- The voice is configurable in Settings.

## What was proven before building (probes on Chad's Mac, codex-cli 0.163.0, macOS 26.3.1)

- `thread/realtime/start` over the **WebSocket** transport refuses a ChatGPT login: `realtime conversation requires API key auth`. Over **WebRTC** it works on the ChatGPT login: an Electron `RTCPeerConnection` offer (one audio transceiver plus an `oai-events` data channel) got `thread/realtime/started` (version v3), an answer SDP through `thread/realtime/sdp`, and a connected peer.
- Spoken round trip: synthesized speech ("what is two plus two") fed into the outgoing track produced user and assistant transcript deltas and audible reply audio (peak 0.3).
- Delegation: "have Codex list the files in this folder" made the voice hand a turn to the Codex agent on the same thread (`delegation.created`); Codex ran `rg --files`, answered, and the voice spoke the answer ("I found three..."). The delegated turn arrives as an ordinary `turn/started` ... `turn/completed` with a `userMessage` item whose text wraps the request in `<realtime_delegation><input>...</input>`.
- A delegated turn runs on the thread's model; a thread with no model fell back to a config default the account cannot use (`model_not_found`), so live voice runs only on a thread Orbit started with a model.
- v3 has no `defaultV3` in `thread/realtime/listVoices`; v3 voices: juniper, maple, spruce, ember, vale, breeze, arbor, sol, cove, aube, bubbie, haetsal, hanul, himari, leher, miko, neer, porto, rindo, rio, rivage, selva, sonna, tinta, viola. v3 requires `outputModality: 'audio'`.
- On-device transcription: macOS 26 `SpeechTranscriber` (Speech framework, `SpeechAnalyzer`) transcribed a 4.6 s clip exactly in 0.34 s with authorization status not determined, so no permission prompt. The en_US model downloads once through `AssetInventory`.
- Spoken replies: Electron's `speechSynthesis` lists 180 local macOS voices (41 English) and speaks to completion.

## Behavior

### The mic button

One round mic button sits beside Send in every composer.

- **Reply composer (a thread view):** the button starts voice for that session. While voice is on, the button shows it is listening, a line under the box says which engine is running ("Live voice" or "Turn by turn") and what it is doing, and pressing the button again ends voice.
- **New-session box (the board, and New Child Session in a thread):** voice starts the conversation (Chad, 2026-12-02, TOOL-8). The first utterance, after anything typed and with the attached files, starts the session on the picked model, folder and permission, the way Send would. Its thread always opens (whatever Settings say about opening new sessions), and voice carries on there by itself: live on a Codex session, turn by turn otherwise, speaking the answer to what was said. When the session cannot start now (no folder, another send out) or the start fails, the words wait in the box. A typed Send is unchanged.

### Which engine a session gets

Main decides per session, at the moment voice starts:

- **Live** when the session is an Orbit run on Codex, Orbit's own app-server holds (or can resume) its thread, and the Codex account is signed in. Live voice is a WebRTC session on that thread.
- **Turn by turn** otherwise: Claude sessions, outside sessions, Codex threads another app holds, or no Codex sign-in.
- When live voice is chosen but fails to start, the line says why and voice continues turn by turn. That is shown, never silent.

### Live voice (Codex)

- The renderer captures the mic with echo cancellation and noise suppression, opens the peer connection, and plays the remote audio. Main relays the offer and answer through `thread/realtime/start` and `thread/realtime/sdp`.
- Start params: `version: 'v3'`, `outputModality: 'audio'`, `transport: { type: 'webrtc', sdp }`, `voice` from Settings, and `realtimeStartInstructions` from the chosen speaking style.
- Work the voice hands to Codex is an ordinary turn on the run: the board shows it working, tools and approvals appear as usual, and the thread shows Chad's request as his message (the text inside `<realtime_delegation><input>`, never the wrapper) followed by Codex's answer. Voice small talk ("On it") stays out of the thread.
- Ending voice, leaving the thread view, or the peer dropping calls `thread/realtime/stop`. One live voice at a time: starting another ends the first. Closing or reloading the window ends live voice and every open transcription in main.

### Which session voice talks to

Voice stays on the session it was started on. It follows a reply that moves the view (a reply to an outside session files it as a run, or a held reply goes out later), and the spoken answer is the one to that reply. Any other change of session (another family tab, the board) ends voice, so words meant for one session never reach another.

### Turn by turn (Claude, and every fallback)

- The renderer captures the mic and streams 16 kHz mono PCM to main, which pipes it to `orbit-speech`, a small Swift helper using `SpeechTranscriber` on device. Partial text appears in the composer as Chad speaks.
- **Auto-send on pause:** after speech, about 1.2 s of quiet ends the utterance; the final text goes out through the composer's normal reply path, so held, blocked and steer rules apply exactly as when typing.
- **Spoken reply:** when the session's next final answer arrives, Orbit speaks a short version of it: markdown, code blocks, tables and links removed, cut to the first two sentences (at most about 300 characters), with "The rest is on screen." added when it was cut.
- **Barge-in:** speaking while Orbit speaks stops the speech. Because the Mac's speech output is not part of the browser's echo cancellation, speech during playback must be louder and sustained longer to count, and pressing the mic button also stops it. Barge-in only stops the speech: nothing heard during it is transcribed, and a new utterance opens only on fresh speech after 300 ms of quiet, so Orbit's own words are never sent as Chad's.
- A spoken reply waits while Chad is mid-utterance, and starts once that utterance is sent.
- Final texts go out in the order they were spoken.
- Listening continues across turns until Chad ends voice.

### Settings: a Voice group

- **Live voice** (shown only when Codex live voice is available): the v3 voices from `thread/realtime/listVoices`, default juniper (the first listed).
- **Speaking style** for live voice: Brief (default: short confirmations, results in a sentence or two) or Detailed (says what Codex is doing as it goes).
- **Spoken replies:** the Mac's voices, English and the system language, novelty voices left out, default the system default.

The two voices are separate because the engines are: Codex sessions speak with the live voice, Claude sessions with the Mac voice. That is the per-agent choice; there is no extra override.

## Out of scope

- Live (interruptible, streaming) voice for Claude sessions.
- Speaking approval requests aloud or answering them by voice.
- Voice in For You and in comparisons.
- Languages other than the system language for dictation.

## Risks

- Every `thread/realtime/*` method is experimental and may change between Codex releases; it sits behind one adapter seam.
- Mac speech output can leak into the mic and trigger barge-in; the threshold and the mic button are the guard, headphones avoid it.
