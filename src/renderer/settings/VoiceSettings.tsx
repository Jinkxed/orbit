import { DropdownSelect } from '@orbit/design-system'
import { useEffect, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import { capitalize } from '../../shared/text'
import type { OrbitBridge } from '../../shared/types'
import { DEFAULT_LIVE_VOICE_STYLE, LIVE_VOICE_STYLES, liveVoiceStyle, VOICE_LIVE_KEY, VOICE_SPEAK_KEY, VOICE_STYLE_KEY } from '../../shared/voice'
import type { LiveVoiceStyle, VoiceBridge } from '../../shared/voice'
import { SettingRow } from './SettingRow'
import styles from './Settings.module.css'
import { SettingsError } from './HousekeepingPicker'
import { useSettingsChoice } from '../state/useSettingsChoice'
import { useVoiceDeps } from '../voice/deps'
import type { Speaker, SpeechVoice } from '../voice/deps'
import type { SettingKey } from '../../shared/settingKeys'

type Settings = OrbitBridge['settings']

const STYLES = LIVE_VOICE_STYLES.map((value) => ({ value, label: capitalize(value) }))

/** The Spoken replies value for the system default voice, stored as an empty setting (no voice chosen). */
const SYSTEM_DEFAULT = ''

/** Apple's novelty voices, left out of Spoken replies. Matched on the name before any "(language)" suffix. */
export const NOVELTY_VOICES = new Set([
  'Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Good News', 'Jester', 'Organ', 'Superstar',
  'Trinoids', 'Whisper', 'Wobble', 'Zarvox', 'Junior', 'Ralph', 'Fred', 'Kathy',
])

/** The Mac voices offered for spoken replies: English and the system language, novelty voices left out. */
export function speakingVoices(voices: SpeechVoice[], systemLanguage: string): SpeechVoice[] {
  const languages = new Set(['en', systemLanguage.split(/[-_]/)[0]!.toLowerCase()])
  return voices.filter(
    (v) => languages.has(v.lang.split(/[-_]/)[0]!.toLowerCase()) && !NOVELTY_VOICES.has(v.name.replace(/\s*\(.*\)\s*$/, '')),
  )
}

const readText = (key: SettingKey) => async (settings: Settings) => (await settings.get(key)) ?? ''
const readLive = readText(VOICE_LIVE_KEY)
const readSpeak = readText(VOICE_SPEAK_KEY)
const readStyle = async (settings: Settings): Promise<LiveVoiceStyle> => liveVoiceStyle(await settings.get(VOICE_STYLE_KEY))

/**
 * The Voice section of Settings. Live voice and Speaking style only when Codex offers live voices (the first listed is
 * the default); Spoken replies from the Mac's voices, which load after start. A pick is saved at once; a failed read
 * or save shows why.
 */
export function VoiceSettings({ settings, voice }: { settings: Settings; voice: VoiceBridge }) {
  const { speaker } = useVoiceDeps()
  const [liveVoices, setLiveVoices] = useState<string[] | null>(null)
  const [liveError, setLiveError] = useState<string | null>(null)
  const macVoices = useMacVoices(speaker)
  const live = useSettingsChoice(settings, '', readLive)
  const style = useSettingsChoice<LiveVoiceStyle>(settings, DEFAULT_LIVE_VOICE_STYLE, readStyle)
  const speak = useSettingsChoice(settings, SYSTEM_DEFAULT, readSpeak)

  useEffect(() => {
    let mounted = true
    voice.liveVoices().then(
      (voices) => mounted && setLiveVoices(voices),
      (err: unknown) => mounted && setLiveError(`Live voices: ${errorMessage(err)}`),
    )
    return () => {
      mounted = false
    }
  }, [voice])

  const liveShown = liveVoices && (liveVoices.includes(live.value) ? live.value : (liveVoices[0] ?? ''))
  // A stored voice the Mac no longer has shows as the default, which is what speaks.
  const speakShown = macVoices.some((v) => v.voiceURI === speak.value) ? speak.value : SYSTEM_DEFAULT
  const error = live.error ?? style.error ?? speak.error ?? liveError

  return (
    <div role="group" aria-label="Voice" className={styles.group}>
      {liveVoices && liveVoices.length > 0 && (
        <>
          <SettingRow label="Live voice" hint="The voice you hear in live Codex conversations.">
            <DropdownSelect
              name="Live voice"
              options={liveVoices.map((v) => ({ value: v, label: capitalize(v) }))}
              value={liveShown ?? ''}
              onValueChange={(next) => next !== liveShown && live.write(next, [[VOICE_LIVE_KEY, next]])}
              hierarchy="secondary"
            />
          </SettingRow>
          <SettingRow label="Speaking style" hint="Brief gives short confirmations. Detailed explains what Codex is doing as it works.">
            <DropdownSelect
              name="Speaking style"
              options={STYLES}
              value={style.value}
              onValueChange={(next) => {
                const picked = liveVoiceStyle(next)
                if (picked !== style.value) style.write(picked, [[VOICE_STYLE_KEY, picked]])
              }}
              hierarchy="secondary"
            />
          </SettingRow>
        </>
      )}
      <SettingRow label="Spoken replies" hint="Use the system voice or pick another voice on this Mac.">
        <DropdownSelect
          name="Spoken replies"
          options={[{ value: SYSTEM_DEFAULT, label: 'System default' }, ...macVoices.map((v) => ({ value: v.voiceURI, label: v.name }))]}
          value={speakShown}
          onValueChange={(next) => next !== speakShown && speak.write(next, [[VOICE_SPEAK_KEY, next]])}
          hierarchy="secondary"
        />
      </SettingRow>
      {error && <SettingsError error={error} />}
    </div>
  )
}

/** The Mac voices for spoken replies, re-read when speechSynthesis reports its list changed. */
function useMacVoices(speaker: Speaker): SpeechVoice[] {
  const [voices, setVoices] = useState(() => readMacVoices(speaker))
  useEffect(() => speaker.onVoicesChanged(() => setVoices(readMacVoices(speaker))), [speaker])
  return voices
}

const readMacVoices = (speaker: Speaker): SpeechVoice[] => speakingVoices(speaker.voices(), navigator.language)
