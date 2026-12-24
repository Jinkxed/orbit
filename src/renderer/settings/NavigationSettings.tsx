import { ToggleGroup } from '@orbit/design-system'
import { FoldHorizontal, MoveHorizontal, PanelLeft, PanelTop, Shapes, Type } from 'lucide-react'
import { SettingsError } from './HousekeepingPicker'
import type { useOrbit } from '../state/useOrbit'
import type { Layout, NavLabels, ThreadWidth } from '../views'
import { SettingRow } from './SettingRow'

export type NavigationPreferences = Pick<ReturnType<typeof useOrbit>,
  | 'layout' | 'layoutError' | 'setLayout'
  | 'topLabels' | 'topLabelsError' | 'setTopLabels'
  | 'railLabels' | 'setRailLabels'
  | 'threadWidth' | 'threadWidthError' | 'setThreadWidth' | 'savingNavigation'
>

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

export function NavigationSettings({
  preferences: { layout, layoutError, setLayout, topLabels, topLabelsError, setTopLabels,
    railLabels, setRailLabels, threadWidth, threadWidthError, setThreadWidth },
  activeNavOnly = false,
}: {
  preferences: NavigationPreferences
  activeNavOnly?: boolean
}) {
  return (
    <>
      <SettingRow label="Layout" hint="Place the main tabs above your work or along the left edge.">
        <ToggleGroup
          aria-label="Tab layout"
          items={LAYOUTS}
          value={layout}
          onValueChange={(v) => setLayout(v as Layout)}
        />
      </SettingRow>
      {layoutError && <SettingsError error={layoutError} />}
      {(!activeNavOnly || layout === 'top') && (
        <>
          <SettingRow label="Top nav" hint="Show tab names or icons when tabs are at the top.">
            <ToggleGroup
              aria-label="Top nav labels"
              items={NAV_LABELS}
              value={topLabels}
              onValueChange={(v) => setTopLabels(v as NavLabels)}
            />
          </SettingRow>
          {topLabelsError && <SettingsError error={topLabelsError} />}
        </>
      )}
      {(!activeNavOnly || layout === 'left') && (
        <>
          <SettingRow label="Left nav" hint="Use icons to leave more room for the board.">
            <ToggleGroup
              aria-label="Left nav labels"
              items={NAV_LABELS}
              value={railLabels}
              onValueChange={(v) => setRailLabels(v as NavLabels)}
            />
          </SettingRow>
        </>
      )}
      <SettingRow label="Session width" hint="Open threads in a reading column or use the full width.">
        <ToggleGroup
          aria-label="Session width"
          items={THREAD_WIDTHS}
          value={threadWidth}
          onValueChange={(v) => setThreadWidth(v as ThreadWidth)}
        />
      </SettingRow>
      {threadWidthError && <SettingsError error={threadWidthError} />}
    </>
  )
}
