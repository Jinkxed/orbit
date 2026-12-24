import { Button, DropdownSelect, Text, VerticalTabs } from '@orbit/design-system'
import {
  ArrowLeft, Blocks, CalendarClock, ChevronRight, FlaskConical, FolderOpen, GitFork,
  ListChecks, Palette, ScrollText, ShieldCheck, TicketCheck, SlidersHorizontal, Smartphone, Speech,
} from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { APPROVAL_HOOK_KEYS, HOOK_PROVIDERS } from '../../shared/approvalHook'
import { usePreferenceEditors } from './usePreferenceEditors'
import type { OrbitBridge } from '../../shared/types'
import { useSetupCovers } from '../state/covered'
import { WorkPreferences } from './WorkPreferences'
import { ApprovalHookSettings } from './ApprovalHookSettings'
import { AppearanceSettings } from './AppearanceSettings'
import { DefaultModelPicker } from './DefaultModelPicker'
import { DelegationPanel } from './DelegationSettings'
import { ExperimentalSettings } from './ExperimentalSettings'
import { ExportSettings } from './ExportSettings'
import { ForYouSettings } from './ForYouSettings'
import { HousekeepingPicker } from './HousekeepingPicker'
import { MobileSettings } from './MobileSettings'
import { OpenStartedPicker } from './OpenStartedPicker'
import { ProvidersSettings } from './ProvidersSettings'
import { ReleaseNotesSettings } from './ReleaseNotesSettings'
import { ScheduleSettings } from './ScheduleSettings'
import { ShiftSettings } from './ShiftSettings'
import { SolarSystemBackgroundSetting, type SolarSystemBackgroundPreference } from './SolarSystemBackgroundSetting'
import { SuggestedRepliesSetting } from './SuggestedRepliesSetting'
import { FeatureFinder } from './FeatureFinder'
import { SupportedFeatures } from './SupportedFeatures'
import { UpdateSettings } from './UpdateSettings'
import { TrackerSettings } from './TrackerSettings'
import { VoiceSettings } from './VoiceSettings'
import { PluginSettings } from '../plugins/PluginSettings'
import { NavigationSettings, type NavigationPreferences } from './NavigationSettings'
import finder from './FeatureFinder.module.css'
import styles from './Settings.module.css'

/**
 * `fill`: the section takes the content area's full height and a wider measure, laying out its own scrolling panes.
 * `onlyShown`: its body mounts only while it shows.
 */
export const SECTIONS = [
  {
    value: 'general', label: 'General', icon: SlidersHorizontal,
    description: 'Choose how you navigate Orbit and what happens when you start a session.',
  },
  {
    value: 'behavior', label: 'How Orbit works', icon: ListChecks, onlyShown: true,
    description: 'Choose what agents can handle on their own and when you want to hear from them.',
  },
  {
    value: 'mobile', label: 'Mobile', icon: Smartphone, onlyShown: true,
    description: 'Pick up a card, reply or start a session from your iPhone. The work runs on this Mac.',
  },
  {
    value: 'appearance', label: 'Appearance', icon: Palette, fill: true,
    description: 'Choose a conversation style and mix color, text and icon themes. Changes apply immediately.',
  },
  {
    value: 'voice', label: 'Voice', icon: Speech,
    description: 'Your Mac reads replies aloud. Live voice options appear when Codex offers them.',
  },
  {
    value: 'providers', label: 'Providers', icon: Blocks,
    description: 'Use Show to include a provider in Orbit. Check the models you want in your picker.',
  },
  {
    value: 'approvals', label: 'Approvals', icon: ShieldCheck,
    description: 'Install a hook to bring tool requests from sessions outside Orbit into Needs you. You still decide which actions to allow.',
  },
  {
    value: 'tracker', label: 'Tracker permissions', icon: TicketCheck, onlyShown: true,
    description: 'Choose which tracker actions sessions can take through their provider’s connectors.',
  },
  {
    value: 'delegation', label: 'Delegation', icon: GitFork,
    description: 'Choose how the lead model shares work in side sessions. The examples show how it might handle a report.',
  },
  {
    value: 'for-you', label: 'Tasks', icon: ListChecks,
    description: 'Orbit can check for follow-ups after an agent finishes a turn.',
  },
  {
    value: 'shifts', label: 'Shifts & schedule', icon: CalendarClock,
    description: 'Set your work hours, schedule Night shift and choose shift preferences.',
  },
  {
    value: 'plugins', label: 'Plugins', icon: Blocks, onlyShown: true,
    description: 'Choose which plugins run on this Mac.',
  },
  {
    value: 'experimental', label: 'Experimental', icon: FlaskConical,
    description: 'Connect your ChatGPT dot to keep one ongoing conversation in Orbit and answer its requests here.',
  },
  {
    value: 'export', label: 'Export', icon: FolderOpen,
    description: 'Find session history and Orbit data on this Mac, or resume a session outside Orbit.',
  },
  {
    value: 'releases', label: 'Release notes', icon: ScrollText, onlyShown: true,
    description: 'See what changed in this version of Orbit and earlier releases, newest first.',
  },
] as const

export type SettingsSection = (typeof SECTIONS)[number]['value']

/** Whether `value` names a Settings section (a pending place from main names one as text). */
export const isSettingsSection = (value: string): value is SettingsSection => SECTIONS.some((s) => s.value === value)

const fills = (s: (typeof SECTIONS)[number]): boolean => 'fill' in s && s.fill
const onlyShown = (s: (typeof SECTIONS)[number]): boolean => 'onlyShown' in s && s.onlyShown

/** The shell owns the selection so links from Shifts, the composer and the bell open the right panel. */
export function SettingsPage({
  navigation,
  solarSystemBackground,
  settings,
  tracker,
  chooseTrackerFolder,
  onChange,
  approvalHook,
  chrome,
  phone,
  voice,
  storage,
  updates,
  releaseNotes,
  plugins,
  onInstallUpdate,
  section,
  focusSchedule,
  onSection,
  onBack,
}: {
  navigation: NavigationPreferences
  solarSystemBackground: SolarSystemBackgroundPreference
  settings: OrbitBridge['settings']
  tracker?: OrbitBridge['tracker']
  onChange?: OrbitBridge['onChange']
  chooseTrackerFolder?(): Promise<string | null>
  approvalHook: OrbitBridge['approvalHook']
  chrome: OrbitBridge['chrome']
  phone: Pick<OrbitBridge, 'mobile' | 'remoteControl' | 'onChange'>
  voice: OrbitBridge['voice']
  storage: OrbitBridge['storage']
  /** The update's state and its changes, for the Updates row. */
  updates: Pick<OrbitBridge, 'updates' | 'onChange'>
  releaseNotes: OrbitBridge['releaseNotes']
  plugins: Pick<OrbitBridge, 'plugins' | 'onChange'>
  /** Restarts into the downloaded update; a failure shows on the shell's error line. */
  onInstallUpdate(): Promise<void>
  /** The section showing. */
  section: SettingsSection
  focusSchedule?: boolean
  onSection(section: SettingsSection): void
  onBack(): void
}) {
  const id = useId()
  const { guided, guidedMounted, guidedVersion, detailed, version } = usePreferenceEditors(section, settings, approvalHook, onChange)
  const mainRef = useRef<HTMLDivElement>(null)

  // Let the container query choose the navigation. Only the tablist has tab panels.
  const pickerRef = useRef<HTMLButtonElement>(null)
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const picker = pickerRef.current!
    const measure = () => setCompact(picker.offsetWidth > 0)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(picker)
    return () => observer.disconnect()
  }, [])

  const scheduleRef = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0
    if (focusSchedule) scheduleRef.current?.focus()
  }, [section, focusSchedule])

  const providerSetup = useRef<HTMLDivElement>(null)
  const setupFocus = useRef<SettingsSection | null>(null)
  const openFeatureSetup = useCallback((next: SettingsSection) => {
    if (next === 'providers') {
      providerSetup.current?.focus()
      return
    }
    setupFocus.current = next
    onSection(next)
  }, [onSection])
  useLayoutEffect(() => {
    if (setupFocus.current !== section) return
    setupFocus.current = null
    document.getElementById(`${id}-${section}-title`)?.focus()
  }, [id, section])

  // Escape anywhere goes back, unless something over the page has it: an open select stops it before the window, a
  // dialog keeps it for itself, and setup over Settings leaves it be.
  const setupCovers = useSetupCovers()
  useEffect(() => {
    if (setupCovers) return
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="dialog"]')) return
      onBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onBack, setupCovers])

  const chooseSection = (next: string) => onSection(next as SettingsSection)
  const sectionBody = (value: SettingsSection) => {
    switch (value) {
      case 'behavior':
        return <WorkPreferences version={guidedVersion} {...guided} openTracker={() => onSection('tracker')} />
      case 'general':
        return (
          <>
            <div className={styles.group}>
              <NavigationSettings preferences={navigation} />
              <SolarSystemBackgroundSetting {...solarSystemBackground} />
            </div>
            <div className={styles.group}>
              <OpenStartedPicker key={version('composer.openStarted')} settings={detailed.settings} />
              <HousekeepingPicker key={version('housekeeping.backend')} settings={detailed.settings} />
              <SuggestedRepliesSetting key={version('housekeeping.suggestedReplies')} settings={detailed.settings} />
            </div>
            <div className={styles.group}>
              <UpdateSettings bridge={updates} onInstall={onInstallUpdate} />
            </div>
          </>
        )
      case 'providers':
        return (
          <>
            {section === 'providers' && !setupCovers && <FeatureFinder onSetup={openFeatureSetup} />}
            <div className={styles.group}>
              <DefaultModelPicker />
              <details className={styles.comparison}>
                <summary>
                  <ChevronRight size={16} aria-hidden />
                  <Text variant="body-emphasis-sm" as="span" tone="inherit">Compare supported features</Text>
                </summary>
                <SupportedFeatures />
              </details>
            </div>
            <div ref={providerSetup} tabIndex={-1} role="group" aria-label="Provider setup" className={finder.providerSetup}>
              <ProvidersSettings settings={settings} chrome={chrome} remoteControl={phone} />
            </div>
          </>
        )
      case 'tracker':
        return tracker && chooseTrackerFolder ? <TrackerSettings bridge={tracker} chooseFolder={chooseTrackerFolder} onChange={onChange} /> : null
      case 'delegation':
        return <DelegationPanel key={version('delegation')} settings={detailed.settings} />
      case 'shifts': {
        // Put the linked controls first so loading Night shift above them cannot push them off screen.
        const shifts = <ShiftSettings key={version('shifts')} settings={detailed.settings} />
        return (
          <>
            {!focusSchedule && shifts}
            <Text ref={scheduleRef} tabIndex={-1} variant="body-title-md" as="h3">Work schedule</Text>
            <ScheduleSettings key={version('schedule')} settings={detailed.settings} />
            {focusSchedule && shifts}
          </>
        )
      }
      case 'approvals':
        return (
          <div className={styles.group}>
            {HOOK_PROVIDERS.map(provider => (
              <ApprovalHookSettings key={version(APPROVAL_HOOK_KEYS[provider])} {...detailed} provider={provider} />
            ))}
          </div>
        )
      case 'for-you':
        return <ForYouSettings key={version('foryou')} settings={detailed.settings} />
      case 'appearance':
        return <AppearanceSettings settings={settings} />
      case 'mobile':
        return <MobileSettings bridge={phone} />
      case 'voice':
        return <VoiceSettings settings={settings} voice={voice} />
      case 'export':
        return <ExportSettings storage={storage} />
      case 'plugins':
        return <PluginSettings bridge={plugins} />
      case 'experimental':
        return <ExperimentalSettings settings={settings} />
      case 'releases':
        return <ReleaseNotesSettings releaseNotes={releaseNotes} />
    }
  }

  return (
    <div className={styles.page}>
      <div className={styles.frame}>
        <div className={styles.sidebar}>
          <Button hierarchy="ghost" startIcon={<ArrowLeft />} onClick={onBack} className={styles.back}>
            Back
          </Button>
          <Text variant="body-title-lg" as="h1" className={styles.title}>
            Settings
          </Text>
          <VerticalTabs
            aria-label="Settings sections"
            className={styles.tabs}
            items={SECTIONS.map(({ value, label, icon: Icon }) => ({
              value,
              label: <span className={styles.tabLabel}><Icon size={16} aria-hidden />{label}</span>,
              panelId: `${id}-${value}`,
            }))}
            value={section}
            onValueChange={chooseSection}
          />
          <DropdownSelect
            ref={pickerRef}
            className={styles.sectionPicker}
            name="Settings section"
            hierarchy="secondary"
            options={SECTIONS}
            value={section}
            onValueChange={chooseSection}
          />
        </div>
        <div ref={mainRef} className={styles.main} data-fill={fills(SECTIONS.find((s) => s.value === section)!) || undefined}>
          {/* Every section stays mounted, the others hidden, so a pick still being applied (an approval hook's file
              write) keeps its row, and its error, when Chad looks at another section. Release history mounts only while it shows. */}
          {SECTIONS.map((s) => (
            <div
              key={s.value}
              role={compact ? 'region' : 'tabpanel'}
              id={`${id}-${s.value}`}
              aria-labelledby={`${id}-${s.value}-title`}
              hidden={s.value !== section}
              className={fills(s) ? `${styles.panel} ${styles.fillPanel}` : styles.panel}
            >
              <header className={styles.intro}>
                <Text variant="heading-h3" as="h2" id={`${id}-${s.value}-title`} tabIndex={-1}>{s.label}</Text>
                <Text variant="body-sm" tone="secondary">{s.description}</Text>
              </header>
              {(s.value === section || !onlyShown(s) || (s.value === 'behavior' && guidedMounted)) && sectionBody(s.value)}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
