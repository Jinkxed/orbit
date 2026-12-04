/** A stored on/off setting that is on unless turned off: unset, or anything but 'off', is on. */
export const onUnlessOff = (value: string | null | undefined): boolean => value !== 'off'

/** The choices of an on/off settings row, as stored. */
export const ON_OFF_OPTIONS = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
]
