/** Automatic desktop notifications for session activity. */
export const WORK_NOTICE_DEFAULTS = {
  'notices.finished': 'off',
  'notices.blocked': 'on',
  'notices.approval': 'on',
} as const

export type WorkNoticeKey = keyof typeof WORK_NOTICE_DEFAULTS

/** Older installs have no saved preference. Only an explicit on/off changes the default. */
export function workNoticeEnabled(key: WorkNoticeKey, value: string | null): boolean {
  return (value === 'on' || value === 'off' ? value : WORK_NOTICE_DEFAULTS[key]) === 'on'
}
