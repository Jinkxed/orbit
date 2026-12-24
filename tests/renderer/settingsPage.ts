import { fireEvent, screen, within } from '@testing-library/react'

export const SETTINGS_SECTIONS = ['General', 'How Orbit works', 'Mobile', 'Appearance', 'Voice', 'Providers', 'Approvals', 'Tracker permissions', 'Delegation', 'Tasks', 'Shifts & schedule', 'Plugins', 'Experimental', 'Export', 'Release notes'] as const
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]

/** A section's tab, found within the section nav: the navigation strip has a Tasks tab too. */
export const sectionTab = (name: SettingsSection) =>
  within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: new RegExp(`^${name}`) })

/** Opens the Settings page when it is not showing, picks a section, and returns its panel. */
export async function openSettingsSection(name: SettingsSection): Promise<HTMLElement> {
  const gear = await screen.findByRole('button', { name: 'Settings' })
  if (gear.getAttribute('aria-pressed') !== 'true') fireEvent.click(gear)
  await screen.findByRole('tablist', { name: 'Settings sections' })
  fireEvent.click(sectionTab(name))
  return screen.getByRole('tabpanel')
}
