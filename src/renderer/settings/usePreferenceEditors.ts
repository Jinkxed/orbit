import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { APPROVAL_HOOK_KEYS } from '../../shared/approvalHook'
import type { OrbitBridge } from '../../shared/types'
import type { SettingsSection } from './SettingsPage'

type Editors = Pick<OrbitBridge, 'settings' | 'approvalHook'>
type Source = 'guided' | 'detailed' | 'external'

// An editor can save several rapid picks from its own optimistic state. A different editor,
// even after reopening Settings, still has the old snapshot until those saves finish.
const owners = new WeakMap<Editors['settings'], Map<string, symbol>>()

function detailPanel(key: string): SettingsSection | undefined {
  if (key === 'delegation') return 'delegation'
  if (key === 'foryou') return 'for-you'
  if (key.endsWith('.approval_hook')) return 'approvals'
  if (key.startsWith('housekeeping.') || key === 'composer.openStarted') return 'general'
  if (key === 'shifts' || key === 'schedule') return 'shifts'
}

const editorKey = (name: string) => name.startsWith('foryou.') ? 'foryou' : name.startsWith('tickets.') ? 'tickets' : name

/** Keep a panel's own optimistic edits intact. Its counterpart refreshes after a save,
 * once it is visible and all writes to the same editor have settled. */
export function usePreferenceEditors(section: SettingsSection, settings: Editors['settings'], approvalHook: Editors['approvalHook'], onChange?: OrbitBridge['onChange']) {
  const [guidedMounted, setGuidedMounted] = useState(section === 'behavior')
  const pending = useRef(new Map<string, { panel: SettingsSection; key: string }>())
  const writing = useRef(new Map<string, number>())
  const [versions, setVersions] = useState<Record<string, number>>({})
  const resume = useRef(() => {})
  const invalidate = useCallback((key: string, source: Source) => {
    const detail = detailPanel(key)
    if (detail && source !== 'detailed') pending.current.set(detail + key, { panel: detail, key })
    if (source !== 'guided' && (key === 'foryou' || key === 'delegation' || key === 'tickets' ||
        key.startsWith('notices.') || key.startsWith('housekeeping.') || key.endsWith('.approval_hook'))) {
      pending.current.set('behavior' + key, { panel: 'behavior', key })
    }
    resume.current()
  }, [])
  useLayoutEffect(() => {
    if (section === 'behavior' && !guidedMounted) {
      // First visit reads the current store on mount.
      setGuidedMounted(true)
      for (const [id, entry] of pending.current) if (entry.panel === 'behavior') pending.current.delete(id)
    }
    const flush = () => {
      if (document.hidden) return
      for (const [id, { panel, key }] of pending.current) {
        if (panel !== section || writing.current.has(key)) continue
        pending.current.delete(id)
        setVersions(prev => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }))
      }
    }
    resume.current = flush
    flush()
    const off = onChange?.(event => {
      if (event.kind !== 'settings') return
      const key = editorKey(event.key)
      // Another Settings window or a reviewed request may finish while this editor is open.
      if (event.reviewed || !writing.current.has(key)) invalidate(key, 'external')
    })
    document.addEventListener('visibilitychange', flush)
    return () => {
      resume.current = () => {}
      off?.()
      document.removeEventListener('visibilitychange', flush)
    }
  }, [section, guidedMounted, invalidate, onChange])
  const editors = useMemo(() => {
    const forSource = (source: Source): Editors => {
      const owner = Symbol(source)
      const save = async <T>(name: string, write: () => Promise<T>) => {
        const key = editorKey(name)
        const writes = writing.current
        let active = owners.get(settings)
        if (!active) owners.set(settings, active = new Map())
        if (active.has(key) && active.get(key) !== owner) {
          throw new Error('This setting is still saving in another panel. Try again after it finishes.')
        }
        active.set(key, owner)
        writes.set(key, (writes.get(key) ?? 0) + 1)
        try {
          const result = await write()
          invalidate(key, source)
          return result
        } catch (err) {
          // A failed record write already reloads the record. Preserve its error and draft.
          if (key === 'delegation' || key === 'schedule' || key === 'shifts') {
            pending.current.delete((source === 'guided' ? 'behavior' : detailPanel(key)!) + key)
          }
          throw err
        } finally {
          const left = writes.get(key)! - 1
          if (left) writes.set(key, left)
          else {
            writes.delete(key)
            active.delete(key)
            resume.current()
          }
        }
      }
      return {
        settings: {
          get: key => settings.get(key),
          set: (...args) => save(args[0], () => settings.set(...args)),
        },
        approvalHook: {
          status: provider => approvalHook.status(provider),
          set: (provider, on) => save(APPROVAL_HOOK_KEYS[provider], () => approvalHook.set(provider, on)),
        },
      }
    }
    return { guided: forSource('guided'), detailed: forSource('detailed') }
  }, [settings, approvalHook, invalidate])
  const version = (key: string) => key + (versions[detailPanel(key)! + key] ?? 0)
  const guidedVersion = (key: string) => key + (versions['behavior' + key] ?? 0)
  return { ...editors, guidedMounted, version, guidedVersion }
}
