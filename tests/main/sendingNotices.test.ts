import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Notifications } from '../../src/main/notifications'
import { openDb, transaction } from '../../src/main/store/db'
import { onSendingNotice, setSetting } from '../../src/main/store/settings'
import { type DetectedAgents, everyAgent } from '../../src/shared/agents'
import { shownThrough, type SendingNotification } from '../../src/shared/notifications'
import { type Company, SENDING, type SendingId } from '../../src/shared/sending'
import type { SettingKey } from '../../src/shared/settingKeys'
import { writeStaleSetting } from './helpers'

let dir: string
let file: string
let db: DatabaseSync
let heard: ReturnType<typeof vi.fn<() => void>>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-sending-'))
  file = join(dir, 'orbit.db')
  db = openDb(file)
  heard = vi.fn()
  onSendingNotice(db, heard)
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const bell = (on = db) => new Notifications(on, '0.1.0', () => ({ releases: null, error: null }))
const sendingNotices = (on = db): SendingNotification[] => bell(on).list().filter((n): n is SendingNotification => n.kind === 'sending')

/** The notice a setting that always sends to one company keeps when it turns on (its notice names that company itself). */
const noticeOf = (id: SendingId) => SENDING[id].notice('OpenAI')

/** Each sending setting, by the key that turns it on, with what it must already have on (the dot's two keys). */
const CASES: { id: SendingId; key: SettingKey; before?: [SettingKey, string][] }[] = [
  { id: 'claudeRemoteControl', key: 'claude.remoteControl' },
  { id: 'codexRemoteControl', key: 'codex.remoteControl' },
  // The dot and its updates are each on unless turned off: turning either back on with the other on starts the updates.
  { id: 'dotUpdates', key: 'dot.updates', before: [['dot.updates', 'off']] },
  { id: 'dotUpdates', key: 'dot.enabled', before: [['dot.enabled', 'off']] },
]

describe('a notice when a setting starts sending session content', () => {
  it.each(CASES)('turning $key on keeps exactly one $id notice, unread in the bell, and tells the listener once', ({ id, key, before = [] }) => {
    for (const [k, v] of before) setSetting(db, k, v)
    expect(sendingNotices()).toEqual([])
    setSetting(db, key, 'on')
    const [notice, ...rest] = sendingNotices()
    expect(rest).toEqual([])
    expect(notice).toMatchObject({ kind: 'sending', ...noticeOf(id), section: SENDING[id].section, read: false })
    expect(heard).toHaveBeenCalledTimes(1)
    // It is shown on the desktop once: taken, it is never taken again, and stays listed.
    expect(bell().takeUnshownSending().map((n) => n.id)).toEqual([notice!.id])
    expect(bell().takeUnshownSending()).toEqual([])
    expect(sendingNotices()).toHaveLength(1)
  })

  it.each(CASES)('setting $key on again, or off, keeps no other notice', ({ key, before = [] }) => {
    for (const [k, v] of before) setSetting(db, k, v)
    setSetting(db, key, 'on')
    setSetting(db, key, 'on')
    setSetting(db, key, 'off')
    expect(sendingNotices()).toHaveLength(1)
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it('turns on again after being turned off: one notice for each turn-on', () => {
    setSetting(db, 'claude.remoteControl', 'on')
    setSetting(db, 'claude.remoteControl', 'off')
    setSetting(db, 'claude.remoteControl', 'on')
    expect(sendingNotices().map((n) => n.title)).toEqual([noticeOf('claudeRemoteControl').title, noticeOf('claudeRemoteControl').title])
    expect(heard).toHaveBeenCalledTimes(2)
  })

  it("keeps none when the dot's updates are on but the dot stays off, and one once the dot turns on", () => {
    setSetting(db, 'dot.enabled', 'off')
    setSetting(db, 'dot.updates', 'off')
    setSetting(db, 'dot.updates', 'on')
    expect(sendingNotices()).toEqual([])
    setSetting(db, 'dot.enabled', 'on')
    expect(sendingNotices().map((n) => n.title)).toEqual([noticeOf('dotUpdates').title])
  })

  it("keeps none for the dot's first on: unset, both are already on", () => {
    setSetting(db, 'dot.enabled', 'on')
    setSetting(db, 'dot.updates', 'on')
    expect(sendingNotices()).toEqual([])
    expect(heard).not.toHaveBeenCalled()
  })

  it('a launch with a setting already on posts none', () => {
    // As a database from before this launch holds it: on, with no notice kept.
    writeStaleSetting(db, 'claude.remoteControl', 'on')
    db.close()
    db = openDb(file)
    expect(bell().takeUnshownSending()).toEqual([])
    setSetting(db, 'claude.remoteControl', 'on')
    expect(sendingNotices()).toEqual([])
  })

  it('a turn-on before anything listens (a migration at launch) is shown once, at the launch, and not again at the next', () => {
    db.close()
    db = openDb(file)
    // No listener on this database yet, as when a migration writes before the app is wired.
    setSetting(db, 'codex.remoteControl', 'on')
    expect(heard).not.toHaveBeenCalled()
    expect(bell().takeUnshownSending().map((n) => n.title)).toEqual([noticeOf('codexRemoteControl').title])
    db.close()
    db = openDb(file)
    expect(bell().takeUnshownSending()).toEqual([])
    expect(sendingNotices()).toHaveLength(1)
  })

  it('a write that rolls back keeps no notice and tells no one', () => {
    expect(() =>
      transaction(db, () => {
        setSetting(db, 'claude.remoteControl', 'on')
        throw new Error('rolled back')
      }),
    ).toThrow('rolled back')
    expect(sendingNotices()).toEqual([])
    expect(heard).not.toHaveBeenCalled()
  })

  it('a sending notice is marked read with the session notices the bell showed, and one after them stays unread', () => {
    const store = bell()
    store.addSessionNotice({ title: 'Done', body: '', session: 'Rename the widgets', link: 'orbit://session/claude/s1' })
    setSetting(db, 'claude.remoteControl', 'on')
    const shown = shownThrough(store.list())
    setSetting(db, 'codex.remoteControl', 'on')
    store.markAllRead(shown)
    expect(store.list().map((n) => [n.kind === 'sending' ? n.title : n.kind, n.read])).toEqual([
      [noticeOf('codexRemoteControl').title, false],
      [noticeOf('claudeRemoteControl').title, true],
      ['session', true],
    ])
  })
})

describe('a notice when housekeeping or Tasks starts sending session content to another company', () => {
  /** What detection found: every agent installed, unless a test says otherwise. */
  let detected: DetectedAgents | null

  beforeEach(() => {
    detected = everyAgent('installed')
    onSendingNotice(db, heard, () => detected)
    // A finished setup on Claude: the defaults housekeeping and Tasks follow while no agent of their own is stored.
    writeStaleSetting(db, 'onboarding.done', '1')
    writeStaleSetting(db, 'agent.preferred', 'claude')
  })

  const said = () => sendingNotices().map((n) => [n.title, n.body, n.section])
  const told = (id: 'housekeeping' | 'tasks', to: Company) => {
    const { title, body } = SENDING[id].notice(to)
    return [title, body, SENDING[id].section]
  }

  it('keeps automatic work paused when a preferred Copilot CLI is hidden or missing', () => {
    writeStaleSetting(db, 'agent.preferred', 'copilot')
    setSetting(db, 'providers.hidden', '["copilot"]')
    expect(said()).toEqual([])
    setSetting(db, 'housekeeping.backend', 'claude')
    expect(said()).toEqual([told('housekeeping', 'Anthropic')])
  })

  it('switching housekeeping to another company keeps one notice naming it, what is sent and where to turn it off', () => {
    setSetting(db, 'housekeeping.backend', 'codex')
    expect(said()).toEqual([told('housekeeping', 'OpenAI')])
    expect(sendingNotices()[0]!.body).toBe(
      "OpenAI now gets each session's request and latest answer, whichever provider runs it, to write titles and spot what needs you. Turn it off in Settings > General.",
    )
    expect(heard).toHaveBeenCalledTimes(1)
    expect(bell().takeUnshownSending()).toHaveLength(1)
  })

  it('housekeeping keeps none for its own company, the same value again, or turning it off', () => {
    // Unset, it runs on the default agent (Claude): picking Claude names the company it already sends to.
    setSetting(db, 'housekeeping.backend', 'claude')
    setSetting(db, 'housekeeping.backend', 'claude')
    setSetting(db, 'housekeeping.backend', 'off')
    expect(said()).toEqual([])
    expect(heard).not.toHaveBeenCalled()
  })

  it('turning housekeeping back on names its company once, and each later switch once more', () => {
    setSetting(db, 'housekeeping.backend', 'off')
    setSetting(db, 'housekeeping.backend', 'gemini')
    setSetting(db, 'housekeeping.backend', 'gemini')
    setSetting(db, 'housekeeping.backend', 'codex')
    expect(said()).toEqual([told('housekeeping', 'OpenAI'), told('housekeeping', 'Google')])
    expect(heard).toHaveBeenCalledTimes(2)
  })

  it("switching Tasks to another company keeps one notice, and none for another mode or the provider's own company", () => {
    setSetting(db, 'foryou.mode', 'suggests')
    setSetting(db, 'foryou.provider', 'claude')
    expect(said()).toEqual([])
    setSetting(db, 'foryou.provider', 'gemini')
    expect(said()).toEqual([told('tasks', 'Google')])
    expect(sendingNotices()[0]!.body).toBe(
      "Google now gets each session's final answer, title and folder when a turn ends, whichever provider runs it, to keep your task list. Turn it off in Settings > Tasks.",
    )
  })

  it('turning Tasks back on names its company once; turning it off keeps none', () => {
    setSetting(db, 'foryou.provider', 'codex')
    setSetting(db, 'foryou.mode', 'off')
    setSetting(db, 'foryou.mode', 'off')
    setSetting(db, 'foryou.mode', 'edits')
    expect(said()).toEqual([told('tasks', 'OpenAI'), told('tasks', 'OpenAI')])
  })

  it('a new default agent moves what follows it: one notice for each, none for what has an agent of its own', () => {
    setSetting(db, 'agent.preferred', 'codex')
    expect(said()).toEqual([told('tasks', 'OpenAI'), told('housekeeping', 'OpenAI')])
    // Tasks pinned to its agent, housekeeping following the default: only housekeeping moves.
    setSetting(db, 'foryou.provider', 'codex')
    setSetting(db, 'agent.preferred', 'gemini')
    expect(said()).toEqual([told('housekeeping', 'Google'), told('tasks', 'OpenAI'), told('housekeeping', 'OpenAI')])
  })

  it('hiding the default agent moves what follows it to the agent that runs instead, and showing it moves it back', () => {
    setSetting(db, 'foryou.mode', 'off')
    setSetting(db, 'providers.hidden', '["claude"]')
    expect(said()).toEqual([told('housekeeping', 'OpenAI')])
    setSetting(db, 'providers.hidden', '[]')
    expect(said()).toEqual([told('housekeeping', 'Anthropic'), told('housekeeping', 'OpenAI')])
  })

  it('pinning Tasks to the agent it already runs on keeps none, even when that is not the stored default', () => {
    // The stored default is missing, so Tasks runs on the first agent found; its first run stores that one.
    detected = { claude: 'missing', codex: 'installed', gemini: 'installed', copilot: 'missing' }
    setSetting(db, 'foryou.provider', 'codex')
    expect(said()).toEqual([])
  })

  it("keeps none during setup: a default install's first choices are its defaults", () => {
    db.prepare("DELETE FROM settings WHERE key IN ('onboarding.done', 'agent.preferred')").run()
    setSetting(db, 'onboarding.pending', '1')
    setSetting(db, 'providers.hidden', '["gemini"]')
    setSetting(db, 'agent.preferred', 'codex')
    setSetting(db, 'foryou.provider', 'codex')
    setSetting(db, 'onboarding.done', '1')
    setSetting(db, 'onboarding.pending', '0')
    expect(said()).toEqual([])
    // Once setup is finished, a switch is told.
    setSetting(db, 'housekeeping.backend', 'claude')
    expect(said()).toEqual([told('housekeeping', 'Anthropic')])
  })

  it('a launch or an upgrade with another company already set keeps none, nor does writing that value again', () => {
    // As a database from before this launch holds them: set, with no notice kept.
    writeStaleSetting(db, 'housekeeping.backend', 'gemini')
    writeStaleSetting(db, 'foryou.provider', 'codex')
    db.close()
    db = openDb(file)
    onSendingNotice(db, heard, () => detected)
    expect(bell().takeUnshownSending()).toEqual([])
    setSetting(db, 'housekeeping.backend', 'gemini')
    setSetting(db, 'foryou.provider', 'codex')
    expect(said()).toEqual([])
    expect(heard).not.toHaveBeenCalled()
  })

  it('before any detection finishes, hiding the default agent is told as the move it becomes once detection lands', () => {
    detected = null
    setSetting(db, 'providers.hidden', '["claude"]')
    expect(said()).toEqual([told('tasks', 'OpenAI'), told('housekeeping', 'OpenAI')])
    // Detection then finds what it was read as: nothing more to tell.
    detected = { claude: 'installed', codex: 'installed', gemini: 'installed', copilot: 'missing' }
    setSetting(db, 'providers.hidden', '["claude"]')
    expect(said()).toHaveLength(2)
  })

  it('before any detection finishes, a switch reads the stored default and is still told once', () => {
    detected = null
    setSetting(db, 'housekeeping.backend', 'claude')
    setSetting(db, 'housekeeping.backend', 'gemini')
    expect(said()).toEqual([told('housekeeping', 'Google')])
  })
})
