import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { VoiceDepsProvider } from '../../src/renderer/voice/deps'
import type { SpeechVoice } from '../../src/renderer/voice/deps'
import { speakingVoices, VoiceSettings } from '../../src/renderer/settings/VoiceSettings'
import { VOICE_LIVE_KEY, VOICE_SPEAK_KEY, VOICE_STYLE_KEY } from '../../src/shared/voice'
import { memorySettings } from './helpers'
import { openSettingsSection, sectionTab } from './settingsPage'
import { fakeDeps, fakeVoiceBridge } from './voiceFakes'

const v = (name: string, lang: string): SpeechVoice => ({ voiceURI: `com.apple.voice.${name.replace(/\W/g, '')}`, name, lang })

const MAC_VOICES = [
  v('Samantha', 'en-US'),
  v('Albert', 'en-US'),
  v('Bad News', 'en-US'),
  v('Daniel', 'en-GB'),
  v('Eddy (English (US))', 'en-US'),
  v('Zarvox', 'en-US'),
  v('Thomas', 'fr-FR'),
  v('Anna', 'de-DE'),
  v('Whisper', 'en-US'),
]

const language = Object.getOwnPropertyDescriptor(Navigator.prototype, 'language')!
afterEach(() => {
  Object.defineProperty(Navigator.prototype, 'language', language)
})

function setup({ live = ['juniper', 'maple', 'spruce'] as string[] | null, seed = {} as Record<string, string>, voices = MAC_VOICES } = {}) {
  const voice = fakeVoiceBridge()
  voice.bridge.liveVoices.mockResolvedValue(live)
  const env = fakeDeps(voices)
  const settings = memorySettings(seed)
  render(
    <VoiceDepsProvider value={env.deps}>
      <VoiceSettings settings={settings} voice={voice.bridge} />
    </VoiceDepsProvider>,
  )
  return { voice, env, settings }
}

const options = () => screen.getAllByRole('option').map((o) => o.textContent)

describe('VoiceSettings', () => {
  it('lists the live voices capitalized, the first as the default, and saves a pick', async () => {
    const { settings } = setup()
    const trigger = await screen.findByRole('button', { name: 'Live voice: Juniper' })
    fireEvent.click(trigger)
    expect(options()).toEqual(['Juniper', 'Maple', 'Spruce'])
    fireEvent.click(screen.getByRole('option', { name: 'Maple' }))
    await waitFor(() => expect(settings.set).toHaveBeenCalledWith(VOICE_LIVE_KEY, 'maple'))
    expect(screen.getByRole('button', { name: 'Live voice: Maple' })).toBeInTheDocument()
  })

  it('shows the stored live voice and speaking style', async () => {
    setup({ seed: { [VOICE_LIVE_KEY]: 'spruce', [VOICE_STYLE_KEY]: 'detailed' } })
    expect(await screen.findByRole('button', { name: 'Live voice: Spruce' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Speaking style: Detailed' })).toBeInTheDocument()
  })

  it('speaking style is Brief by default and saves Detailed', async () => {
    const { settings } = setup()
    fireEvent.click(await screen.findByRole('button', { name: 'Speaking style: Brief' }))
    expect(options()).toEqual(['Brief', 'Detailed'])
    fireEvent.click(screen.getByRole('option', { name: 'Detailed' }))
    await waitFor(() => expect(settings.set).toHaveBeenCalledWith(VOICE_STYLE_KEY, 'detailed'))
  })

  it('without live voice, only Spoken replies shows', async () => {
    const { voice } = setup({ live: null })
    await waitFor(() => expect(voice.bridge.liveVoices).toHaveBeenCalled())
    const group = screen.getByRole('group', { name: 'Voice' })
    expect(within(group).queryByRole('button', { name: /^Live voice/ })).not.toBeInTheDocument()
    expect(within(group).queryByRole('button', { name: /^Speaking style/ })).not.toBeInTheDocument()
    expect(within(group).getByRole('button', { name: 'Spoken replies: System default' })).toBeInTheDocument()
  })

  it('a failed live voice read says why', async () => {
    const voice = fakeVoiceBridge()
    voice.bridge.liveVoices.mockRejectedValue(new Error('Codex did not answer'))
    render(
      <VoiceDepsProvider value={fakeDeps().deps}>
        <VoiceSettings settings={memorySettings()} voice={voice.bridge} />
      </VoiceDepsProvider>,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('Live voices: Codex did not answer')
  })

  it('Spoken replies: System default first, English voices without the novelty ones, and saves the voice', async () => {
    Object.defineProperty(Navigator.prototype, 'language', { get: () => 'en-US', configurable: true })
    const { settings } = setup()
    fireEvent.click(await screen.findByRole('button', { name: 'Spoken replies: System default' }))
    expect(options()).toEqual(['System default', 'Samantha', 'Daniel', 'Eddy (English (US))'])
    fireEvent.click(screen.getByRole('option', { name: 'Daniel' }))
    await waitFor(() => expect(settings.set).toHaveBeenCalledWith(VOICE_SPEAK_KEY, 'com.apple.voice.Daniel'))
    // Back to the system default stores no voice.
    fireEvent.click(screen.getByRole('button', { name: 'Spoken replies: Daniel' }))
    fireEvent.click(screen.getByRole('option', { name: 'System default' }))
    await waitFor(() => expect(settings.set).toHaveBeenLastCalledWith(VOICE_SPEAK_KEY, ''))
  })

  it('Spoken replies adds the system language and lists voices that load later', async () => {
    Object.defineProperty(Navigator.prototype, 'language', { get: () => 'fr-CA', configurable: true })
    const { env } = setup({ voices: [], seed: { [VOICE_SPEAK_KEY]: 'com.apple.voice.Thomas' } })
    // The stored voice is not loaded yet: it shows as the default, which is what would speak.
    expect(await screen.findByRole('button', { name: 'Spoken replies: System default' })).toBeInTheDocument()
    act(() => env.setVoices(MAC_VOICES))
    fireEvent.click(await screen.findByRole('button', { name: 'Spoken replies: Thomas' }))
    expect(options()).toEqual(['System default', 'Samantha', 'Daniel', 'Eddy (English (US))', 'Thomas'])
  })

  it('speakingVoices matches the novelty names before a language suffix', () => {
    expect(speakingVoices([v('Fred (English (US))', 'en-US'), v('Reed (English (US))', 'en-US')], 'en').map((x) => x.name)).toEqual([
      'Reed (English (US))',
    ])
  })

  it('has its own section on the settings page, right after Appearance, and that section shows the Voice group', async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    const panel = await openSettingsSection('Voice')
    const names = within(screen.getByRole('tablist', { name: 'Settings sections' }))
      .getAllByRole('tab')
      .map((t) => t.textContent ?? '')
    const appearance = names.findIndex((n) => n.startsWith('Appearance'))
    expect(appearance).toBeGreaterThanOrEqual(0)
    expect(names[appearance + 1]).toMatch(/^Voice/)
    expect(sectionTab('Voice')).toHaveAttribute('aria-selected', 'true')
    expect(await within(panel).findByRole('group', { name: 'Voice' })).toBeInTheDocument()
    expect(within(panel).queryByRole('group', { name: 'Appearance' })).not.toBeInTheDocument()
  })
})
