import type { SettingKey } from './settingKeys'

/** A stored on/off setting that is on unless turned off: unset, or anything but 'off', is on. */
export const onUnlessOff = (value: string | null | undefined): boolean => value !== 'off'

/** A stored on/off setting that is off unless turned on: only 'on' is on (an opt-in, such as remote control). */
export const offUnlessOn = (value: string | null | undefined): boolean => value === 'on'

/**
 * Reads the on/off setting `key` as its settings row shows it, 'on' or 'off', deciding with `isOn` (onUnlessOff, or
 * offUnlessOn for an opt-in). A settings choice's read (useSettingsChoice).
 */
export const readOnOff =
  (key: SettingKey, isOn: (value: string | null) => boolean = onUnlessOff) =>
  async (settings: { get(key: SettingKey): Promise<string | null> }): Promise<string> =>
    isOn(await settings.get(key)) ? 'on' : 'off'

/** The choices of an on/off settings row, as stored. */
export const ON_OFF_OPTIONS = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
]
