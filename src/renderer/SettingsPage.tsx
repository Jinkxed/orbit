import { Button, Text, ToggleGroup, VerticalTabs } from '@orbit/design-system'
import { ArrowLeft, FoldHorizontal, MoveHorizontal, PanelLeft, PanelTop, Shapes, Type } from 'lucide-react'
import { useEffect, useId, useRef } from 'react'
import type { OrbitBridge } from '../shared/types'
import { useSetupCovers } from './state/covered'
import { ApprovalHookSettings } from './ApprovalHookSettings'
import { AppearanceSettings } from './AppearanceSettings'
import { DefaultModelPicker } from './DefaultModelPicker'
import { ExperimentalSettings } from './ExperimentalSettings'
import { ExportSettings } from './ExportSettings'
import { ForYouSettings } from './ForYouSettings'
import { HousekeepingPicker, SettingsError } from './HousekeepingPicker'
import { OpenStartedPicker } from './OpenStartedPicker'
import { ProvidersSettings } from './ProvidersSettings'
import { ReleaseNotesSettings } from './ReleaseNotesSettings'
import { ScheduleSettings } from './ScheduleSettings'
import { ShiftSettings } from './ShiftSettings'
import { SupportedFeatures } from './SupportedFeatures'
import { UpdateSettings } from './UpdateSettings'
import { VoiceSettings } from './VoiceSettings'
import type { Layout, NavLabels, ThreadWidth } from './views'
import styles from './Settings.module.css'

const LAYOUTS = [
  { value: 'top', label: 'Top', icon: <PanelTop /> },
  { value: 'left', label: 'Left', icon: <PanelLeft /> },
] as const

const NAV_LABELS = [
  { value: 'text', label: 'Text', icon: <Type /> },
  { value: 'icons', label: 'Icons', icon: <Shapes /> },
] as const

const THREAD_WIDTHS = [
  { value: 'standard', label: 'Standard', icon: <FoldHorizontal /> },
  { value: 'wide', label: 'Wide', icon: <MoveHorizontal /> },
] as const

/**
 * `fill`: the section takes the content area's full height and a wider measure, laying out its own scrolling panes.
 * `onlyShown`: its body mounts only while it shows (read-only, with no pick in flight to keep).
 */
const SECTIONS = [
  { value: 'general', label: 'General' },
  { value: 'providers', label: 'Providers' },
  { value: 'schedule', label: 'Schedule' },
  { value: 'shifts', label: 'Shifts' },
  { value: 'approvals', label: 'Approvals' },
  { value: 'for-you', label: 'Tasks' },
  { value: 'appearance', label: 'Appearance', fill: true },
  { value: 'voice', label: 'Voice' },
  { value: 'export', label: 'Export' },
  { value: 'experimental', label: 'Experimental' },
  { value: 'supported', label: 'Supported features' },
  { value: 'releases', label: 'Release notes', onlyShown: true },
] as const

export type SettingsSection = (typeof SECTIONS)[number]['value']

const fills = (s: (typeof SECTIONS)[number]): boolean => 'fill' in s && s.fill
const onlyShown = (s: (typeof SECTIONS)[number]): boolean => 'onlyShown' in s && s.onlyShown

/**
 * Settings as a page in the content area: a sidebar on its own surface (Back, the title, the section nav) and the
 * chosen section's rows beside it, each side scrolling on its own. General holds the default agent, the tab layout and labels,
 * how wide a session's thread opens, whether new sessions open, the housekeeping backend, and the version with Check for updates; Providers each agent's
 * presence, whether it is shown, and its usage; Schedule the work days and hours behind the agents-to-you hours ratio,
 * with this week's; Shifts when Night shift runs, the model shifts use and whether the Mac stays awake; Approvals the
 * Claude and Codex approval hooks; then Tasks,
 * Appearance, Voice, Export (where session history lives and how to reach it without Orbit), and Experimental (the
 * ChatGPT dot); last, Supported
 * features, a reference of what Orbit does and does not do with each provider; and Release notes, every release this copy
 * carries (the bell's All release notes opens it). The shell owns which section shows (`section`). Back, or Escape that no open control
 * takes, returns to where Settings was opened from.
 */
export function SettingsPage({
  layout,
  layoutError,
  onLayout,
  topLabels,
  topLabelsError,
  onTopLabels,
  railLabels,
  onRailLabels,
  threadWidth,
  threadWidthError,
  onThreadWidth,
  settings,
  approvalHook,
  chrome,
  remoteControl,
  voice,
  storage,
  updates,
  releaseNotes,
  onInstallUpdate,
  section,
  onSection,
  onBack,
}: {
  layout: Layout
  /** Why the last Layout pick was not saved, until the next pick. */
  layoutError?: string | null
  onLayout(layout: Layout): void
  /** The top strip's and the pinned row's labels. */
  topLabels: NavLabels
  /** Why the last Top nav pick was not saved, until the next pick. */
  topLabelsError?: string | null
  onTopLabels(labels: NavLabels): void
  /** The left rail's labels: icons only is the rail folded. A failed save shows on the shell's error line, as a fold from
   * the rail's own button does. */
  railLabels: NavLabels
  onRailLabels(labels: NavLabels): void
  /** How wide a session's thread opens; its own toggle widens or narrows one session from there. */
  threadWidth: ThreadWidth
  /** Why the last Session width pick was not saved, until the next pick. */
  threadWidthError?: string | null
  onThreadWidth(width: ThreadWidth): void
  settings: OrbitBridge['settings']
  approvalHook: OrbitBridge['approvalHook']
  chrome: OrbitBridge['chrome']
  /** Each provider's phone connection and its changes, for the Phone lines in Providers. */
  remoteControl: Pick<OrbitBridge, 'remoteControl' | 'onChange'>
  voice: OrbitBridge['voice']
  storage: OrbitBridge['storage']
  /** The update's state and its changes, for the Updates row. */
  updates: Pick<OrbitBridge, 'updates' | 'onChange'>
  releaseNotes: OrbitBridge['releaseNotes']
  /** Restarts into the downloaded update; a failure shows on the shell's error line. */
  onInstallUpdate(): Promise<void>
  /** The section showing. */
  section: SettingsSection
  onSection(section: SettingsSection): void
  onBack(): void
}) {
  const id = useId()
  const mainRef = useRef<HTMLDivElement>(null)

  // Every section shares one scroller: each shows from its top.
  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0
  }, [section])

  // Escape anywhere goes back, unless something over the page has it: an open select stops it before the window, a
  // dialog keeps it for itself, and setup over Settings leaves it be.
  const setupCovers = useSetupCovers()
  useEffect(() => {
    if (setupCovers) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="dialog"]')) return
      onBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onBack, setupCovers])

  const sectionBody = (value: SettingsSection) => {
    switch (value) {
      case 'general':
        return (
          <div className={styles.group}>
            <DefaultModelPicker />
            <div className={styles.row}>
              <Text variant="body-sm" tone="secondary">
                Layout
              </Text>
              <ToggleGroup
                aria-label="Tab layout"
                items={LAYOUTS}
                value={layout}
                onValueChange={(v) => onLayout(v as Layout)}
              />
            </div>
            {layoutError && <SettingsError error={layoutError} />}
            <div className={styles.row}>
              <Text variant="body-sm" tone="secondary">
                Top nav
              </Text>
              <ToggleGroup
                aria-label="Top nav labels"
                items={NAV_LABELS}
                value={topLabels}
                onValueChange={(v) => onTopLabels(v as NavLabels)}
              />
            </div>
            {topLabelsError && <SettingsError error={topLabelsError} />}
            <div className={styles.row}>
              <Text variant="body-sm" tone="secondary">
                Left nav
              </Text>
              <ToggleGroup
                aria-label="Left nav labels"
                items={NAV_LABELS}
                value={railLabels}
                onValueChange={(v) => onRailLabels(v as NavLabels)}
              />
            </div>
            <div className={styles.row}>
              <Text variant="body-sm" tone="secondary">
                Session width
              </Text>
              <ToggleGroup
                aria-label="Session width"
                items={THREAD_WIDTHS}
                value={threadWidth}
                onValueChange={(v) => onThreadWidth(v as ThreadWidth)}
              />
            </div>
            {threadWidthError && <SettingsError error={threadWidthError} />}
            <OpenStartedPicker settings={settings} />
            <HousekeepingPicker settings={settings} />
            <UpdateSettings bridge={updates} onInstall={onInstallUpdate} />
          </div>
        )
      case 'providers':
        return <ProvidersSettings settings={settings} chrome={chrome} remoteControl={remoteControl} />
      case 'schedule':
        return <ScheduleSettings settings={settings} />
      case 'shifts':
        return <ShiftSettings settings={settings} />
      case 'approvals':
        return (
          <div className={styles.group}>
            <ApprovalHookSettings settings={settings} approvalHook={approvalHook} />
            <ApprovalHookSettings settings={settings} approvalHook={approvalHook} provider="codex" />
          </div>
        )
      case 'for-you':
        return <ForYouSettings settings={settings} />
      case 'appearance':
        return <AppearanceSettings settings={settings} />
      case 'voice':
        return <VoiceSettings settings={settings} voice={voice} />
      case 'export':
        return <ExportSettings storage={storage} />
      case 'experimental':
        return <ExperimentalSettings settings={settings} />
      case 'supported':
        return <SupportedFeatures />
      case 'releases':
        return <ReleaseNotesSettings releaseNotes={releaseNotes} />
    }
  }

  return (
    <div className={styles.page}>
      <div className={styles.frame}>
        <div className={styles.sidebar}>
          <Button hierarchy="ghost" size="xs" startIcon={<ArrowLeft />} onClick={onBack} className={styles.back}>
            Back
          </Button>
          <Text variant="body-title-lg" as="h1" className={styles.title}>
            Settings
          </Text>
          <VerticalTabs
            aria-label="Settings sections"
            items={SECTIONS.map((s) => ({ ...s, panelId: `${id}-${s.value}` }))}
            value={section}
            onValueChange={(next) => onSection(next as SettingsSection)}
          />
        </div>
        <div ref={mainRef} className={styles.main} data-fill={fills(SECTIONS.find((s) => s.value === section)!) || undefined}>
          {/* Every section stays mounted, the others hidden, so a pick still being applied (an approval hook's file
              write) keeps its row, and its error, when Chad looks at another section. Release notes, the whole
              history, mounts only while it shows. */}
          {SECTIONS.map((s) => (
            <div
              key={s.value}
              role="tabpanel"
              id={`${id}-${s.value}`}
              aria-labelledby={`${id}-${s.value}-title`}
              hidden={s.value !== section}
              className={fills(s) ? `${styles.panel} ${styles.fillPanel}` : styles.panel}
            >
              <Text variant="heading-h3" as="h2" id={`${id}-${s.value}-title`}>
                {s.label}
              </Text>
              {(s.value === section || !onlyShown(s)) && sectionBody(s.value)}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
