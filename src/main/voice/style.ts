import type { LiveVoiceStyle } from '../../shared/voice'

/**
 * realtimeStartInstructions go to the backing Codex model (the app-server's own description), not to the voice: the
 * voice relays what Codex writes. So they ask Codex for answers that read well aloud while keeping the full answer on
 * screen; telling it to leave details out would drop them from the thread too.
 */
const COMMON = [
  'Your answers in this session are also read aloud by a voice, and the person may be listening rather than reading.',
  'Begin each answer with one or two plain sentences that say the result and can be spoken as they are.',
  'Then give the full answer as you normally would: code, file paths, commands and lists in full, for the screen.',
  'When you need an approval, say in that opening line that you are waiting for an approval in Orbit.',
]

/** What each style adds to the common instructions. */
const BY_STYLE: Record<LiveVoiceStyle, string[]> = {
  brief: ['Keep the spoken opening to the result; do not narrate the steps you take.'],
  detailed: ['As you work, write a short line before each step saying what you are about to do, such as the file you are reading or the command you are running.'],
}

/** The realtimeStartInstructions for a speaking style. */
export function liveVoiceInstructions(style: LiveVoiceStyle): string {
  return [...COMMON, ...BY_STYLE[style]].join('\n')
}

/**
 * The realtimeEndInstructions: the start instructions stay in the thread as developer instructions, so ending voice
 * says they no longer apply.
 */
export const LIVE_VOICE_END_INSTRUCTIONS =
  'Your answers are no longer read aloud: the instructions for that no longer apply, so answer as you normally would.'
