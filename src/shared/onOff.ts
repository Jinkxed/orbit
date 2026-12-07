/** A stored on/off setting that is on unless turned off: unset, or anything but 'off', is on. */
export const onUnlessOff = (value: string | null | undefined): boolean => value !== 'off'

/** A stored on/off setting that is off unless turned on: only 'on' is on (an opt-in, such as remote control). */
export const offUnlessOn = (value: string | null | undefined): boolean => value === 'on'

/** The choices of an on/off settings row, as stored. */
export const ON_OFF_OPTIONS = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
]
