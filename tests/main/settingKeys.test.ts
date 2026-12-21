import type { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { getSetting, setSetting } from '../../src/main/store/settings'
import { AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, HIDDEN_KEY, ONBOARDED_KEY, ONBOARDING_PENDING_KEY } from '../../src/shared/agents'
import { APPROVAL_HOOK_KEYS } from '../../src/shared/approvalHook'
import { CHROME_KEYS } from '../../src/shared/chrome'
import { DELEGATION_KEY, delegationRunKey } from '../../src/shared/delegation'
import { DOT_ENABLED_KEY, DOT_UPDATES_KEY } from '../../src/shared/dot'
import { HOUSEKEEPING_KEY, SUGGESTED_REPLIES_KEY } from '../../src/shared/housekeeping'
import { MODELS_SHOWN_KEY } from '../../src/shared/models'
import { REMOTE_CONTROL_KEYS } from '../../src/shared/remoteControl'
import { COMPANY_OF } from '../../src/shared/agents'
import { SENDING, sendingsOf } from '../../src/shared/sending'
import { isSettingKey, isWindowSettingKey, settingValueFits } from '../../src/shared/settingKeys'
import type { OrbitBridge } from '../../src/shared/types'

/**
 * Never called: the typecheck (pnpm typecheck) fails when a line marked @ts-expect-error types, so a key that is not in
 * the registry cannot be read or written, and the window cannot write a key only main writes.
 */
export function unregisteredKeysDoNotType(db: DatabaseSync, bridge: OrbitBridge): void {
  // @ts-expect-error a key Orbit does not know
  getSetting(db, 'not.a.setting')
  // @ts-expect-error a key Orbit does not know
  setSetting(db, 'dot.enabled.extra', 'on')
  // @ts-expect-error a key Orbit does not know
  void bridge.settings.get('not.a.setting')
  // @ts-expect-error a key only main writes
  void bridge.settings.set('orbit.folderGrants', '[]')
  // @ts-expect-error a key only main writes
  void bridge.settings.set(APPROVAL_HOOK_KEYS.claude, 'on')
}

describe('the setting key registry', () => {
  it('knows the keys the app uses, and which of them the window writes', () => {
    const window = [
      AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, HIDDEN_KEY, ONBOARDED_KEY, ONBOARDING_PENDING_KEY, MODELS_SHOWN_KEY, DELEGATION_KEY,
      DOT_ENABLED_KEY, DOT_UPDATES_KEY, HOUSEKEEPING_KEY, SUGGESTED_REPLIES_KEY, ...Object.values(CHROME_KEYS), ...Object.values(REMOTE_CONTROL_KEYS),
      delegationRunKey('r-1'),
    ]
    for (const key of window) expect([key, isWindowSettingKey(key)]).toEqual([key, true])
    const mainOnly = [
      ...Object.values(APPROVAL_HOOK_KEYS), 'orbit.folderGrants', 'notifications.installed.0.1.200', 'commands.builtins.3.claude',
      'outside.cursor.codex', 'outside.cursor.codex.v2', 'gemini.index.offset', 'scan.runs.compressed', 'hours.waitsSince',
    ]
    for (const key of mainOnly) expect([key, isSettingKey(key), isWindowSettingKey(key)]).toEqual([key, true, false])
  })

  it('knows no other key, nor a family key that is not whole', () => {
    for (const key of ['not.a.setting', 'dot.enabled.extra', 'delegation.run.', 'commands.builtins.claude', 'hours.capacity.0', 'constructor', '__proto__', '', 7, null, undefined]) {
      expect([key, isSettingKey(key), isWindowSettingKey(key)]).toEqual([key, false, false])
    }
  })

  it('takes a value only in its key\'s shape', () => {
    expect(settingValueFits('claude.remoteControl', 'on')).toBe(true)
    expect(settingValueFits('claude.remoteControl', 'off')).toBe(true)
    expect(settingValueFits('claude.remoteControl', 'true')).toBe(false)
    expect(settingValueFits('claude.remoteControl', 1)).toBe(false)
    expect(settingValueFits('onboarding.done', '1')).toBe(true)
    expect(settingValueFits('onboarding.done', 'yes')).toBe(false)
    expect(settingValueFits('appearance', '{"color":"slate"}')).toBe(true)
    expect(settingValueFits('appearance', '{')).toBe(false)
    expect(settingValueFits('ui.railWidth', '240')).toBe(true)
    expect(settingValueFits('ui.railWidth', '')).toBe(false)
    expect(settingValueFits('ui.railWidth', 'Infinity')).toBe(false)
    expect(settingValueFits('ui.layout', 'anything at all')).toBe(true)
    expect(settingValueFits('not.a.setting', 'on')).toBe(false)
  })

  it('marks the settings that decide which company gets session content, each naming its Settings page by name', () => {
    expect(['claude.remoteControl', 'codex.remoteControl', 'dot.enabled', 'dot.updates', 'housekeeping.backend', 'foryou.mode', 'foryou.provider'].map(sendingsOf)).toEqual([
      ['claudeRemoteControl'],
      ['codexRemoteControl'],
      ['dotUpdates'],
      ['dotUpdates'],
      ['housekeeping'],
      ['tasks'],
      ['tasks'],
    ])
    // The default agent moves both settings that follow it.
    expect(['agent.preferred', 'providers.hidden'].map(sendingsOf)).toEqual([
      ['housekeeping', 'tasks'],
      ['housekeeping', 'tasks'],
    ])
    // Suggested replies go to housekeeping's company; live voice to a Codex session's own; the rest stay on the Mac.
    expect(['ui.layout', 'housekeeping.suggestedReplies', 'voice.live.voice', 'voice.live.style', 'voice.speak.voice', 'foryou.model', 'claude.chrome'].map(sendingsOf)).toEqual([[], [], [], [], [], [], []])
    const pages = { general: 'Settings > General', providers: 'Settings > Providers', 'for-you': 'Settings > Tasks', experimental: 'Settings > Experimental' }
    for (const s of Object.values(SENDING)) {
      for (const to of new Set(Object.values(COMPANY_OF))) {
        const { title, body } = s.notice(to)
        expect(body).toContain(`Turn it off in ${pages[s.section]}.`)
        // One or two plain sentences, no em dash.
        expect(body.split(/(?<=\.) /).length).toBeLessThanOrEqual(2)
        expect(`${title} ${body}`).not.toMatch(/\u2014/)
      }
    }
  })
})
