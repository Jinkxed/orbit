import { Button, DropdownSelect, Input, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { ShieldCheck } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { useCovered } from '../state/covered'
import { useAction } from '../state/useAction'
import { visibleReads } from '../state/visibleReads'
import { latestRead } from '../state/useBridgeRead'
import type { CliProvider, OrbitBridge } from '../../shared/types'
import { errorMessage } from '../../shared/errors'
import {
  TRACKER_ACTIONS, TRACKER_KINDS, trackerActions,
  type TrackerBridge, type TrackerDestination, type TrackerPolicy, type TrackerScope,
} from '../../shared/trackerPermissions'
import { SettingsError } from './HousekeepingPicker'
import styles from './Settings.module.css'
import tracker from './TrackerSettings.module.css'

const kinds = [{ value: '', label: 'No tracker' }, ...TRACKER_KINDS.map((kind) => ({ value: kind, label: kind }))]
const sessionChoices = [
  { value: 'inherit', label: 'Inherit' },
  { value: 'ask', label: 'Ask all' },
  { value: 'deny', label: 'Deny all' },
]
const customChoice = { value: 'custom', label: 'Custom restrictions' }

function Failure({ error }: { error: string | null }) {
  return error ? <SettingsError error={error} /> : null
}

interface ProjectDestinationProps {
  bridge: TrackerBridge
  chooseFolder(): Promise<string | null>
  onChange?: OrbitBridge['onChange']
  active: boolean
}

export function ProjectTicketDestination({ bridge, chooseFolder, onChange, active }: ProjectDestinationProps) {
  const [folder, setFolder] = useState<string | null>(null)
  const scope = useMemo(() => folder ? { folder } : null, [folder])
  const folderPick = useAction()
  return (
    <div className={tracker.project}>
      <div className={styles.row}>
        <Text variant="body-emphasis-sm">Project destination</Text>
        <Button size="sm" hierarchy="secondary" disabled={folderPick.busy} onClick={() => void folderPick.run(async () => {
          const chosen = await chooseFolder()
          if (chosen) setFolder(chosen)
        })}>Choose project folder…</Button>
      </div>
      {folder && <Text variant="body-sm" tone="secondary" className={tracker.path}>{folder}</Text>}
      <Failure error={folderPick.error} />
      {scope && <PolicyEditor key={scope.folder} bridge={bridge} onChange={onChange} scope={scope} active={active} />}
    </div>
  )
}

export function TrackerSessionSettings({ bridge, provider, nativeRef }: { bridge: TrackerBridge; provider: CliProvider; nativeRef: string }) {
  const [open, setOpen] = useState(false)
  const scope = useMemo(() => ({ provider, nativeRef }), [provider, nativeRef])
  const covered = useCovered()
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ShieldCheck />} aria-label="Session tracker permissions" title="Session tracker permissions" />
      </Dialog.Trigger>
      {open && <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${tracker.dialog}`}>
          <VStack gap="padding-lg">
            <Dialog.Title asChild><Text as="h2" variant="heading-h3">Session tracker permissions</Text></Dialog.Title>
            <Dialog.Description asChild>
              <Text variant="body-sm" tone="secondary">
                Restrict ticket actions for this session and its side sessions. Inherit follows the usual ticket rules, including any parent session restrictions.
              </Text>
            </Dialog.Description>
            <PolicyEditor key={`${provider}:${nativeRef}`} bridge={bridge} scope={scope} active={!covered} onSaved={() => setOpen(false)} />
          </VStack>
        </Dialog.Content>
      </DialogPortal>}
    </Dialog.Root>
  )
}

type EditorScope = NonNullable<TrackerScope>

function PolicyEditor({ bridge, scope, active, onSaved, onChange }: {
  bridge: TrackerBridge
  scope: EditorScope
  active: boolean
  onSaved?(): void
  onChange?: OrbitBridge['onChange']
}) {
  const [policy, setPolicy] = useState<TrackerPolicy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const visible = useRef(active)
  const pending = useRef<ReturnType<typeof visibleReads>>()
  useLayoutEffect(() => {
    visible.current = active
    pending.current?.setActive(active)
  }, [active])
  useEffect(() => {
    const read = latestRead(() => bridge.policy(scope), value => {
      setPolicy(value)
      setError(null)
    }, err => setError(errorMessage(err)))
    const reads = pending.current = visibleReads()
    reads.setActive(visible.current)
    const off = onChange?.(event => {
      if (event.kind === 'trackerPermissions' && 'folder' in scope && event.folder === scope.folder) reads.request(read.reread)
    })
    reads.request(read.reread)
    return () => {
      off?.()
      reads.dispose()
      pending.current = undefined
      read.dispose()
    }
  }, [bridge, scope, onChange])
  if (!policy) return error ? <Failure error={error} /> : <Text variant="body-sm" role="status">Loading ticket settings…</Text>
  return <>
    <Failure error={error} />
    <PolicyForm bridge={bridge} scope={scope} saved={policy} onSaved={next => { setPolicy(next); onSaved?.() }} />
  </>
}

function sameDestination(a?: TrackerDestination, b?: TrackerDestination) {
  return a?.kind === b?.kind && a?.name === b?.name
}

function samePolicy(a: TrackerPolicy, b: TrackerPolicy) {
  return a.directory === b.directory && !!a.confirmDestination === !!b.confirmDestination && sameDestination(a.destination, b.destination) && trackerActions.every(action => a.rules[action] === b.rules[action])
}

function PolicyForm({ bridge, scope, saved, onSaved }: {
  bridge: TrackerBridge
  scope: EditorScope
  saved: TrackerPolicy
  onSaved(next: TrackerPolicy): void
}) {
  const [draft, setDraft] = useState<{ original: TrackerPolicy; value: TrackerPolicy }>()
  const policy = draft?.value ?? saved
  const project = 'folder' in scope
  const conflict = !!draft && !samePolicy(draft.original, saved)
  const setPolicy = (value: TrackerPolicy) => {
    const original = draft?.original ?? saved
    setDraft(samePolicy(value, original) ? undefined : { original, value })
  }
  const save = useAction()
  const destination = policy.destination && { ...policy.destination, name: policy.destination.name.trim() }
  const confirm = !draft && saved.confirmDestination
  const changed = draft && !sameDestination(draft.original.destination, destination)
  const canSave = project ? confirm || (changed && (!destination || destination.name.length > 0)) : !!draft
  return (
    <form className={tracker.form} onSubmit={(e) => {
      e.preventDefault()
      if (!canSave || conflict || save.busy) return
      const original = draft?.original ?? saved
      let next = confirm ? { rules: saved.rules, destination } : policy
      if (project && !confirm) {
        // Standing grants belong to the old destination. Keep the folder's restrictions.
        const rules = { ...original.rules }
        for (const action of trackerActions) if (rules[action] === 'allow') delete rules[action]
        next = destination ? { rules, destination } : { rules }
      }
      void save.run(async () => {
        const savedPolicy = await bridge.savePolicy(scope, next, original)
        setDraft(undefined)
        onSaved(savedPolicy)
      })
    }}>
      {project
        ? <DestinationEditor value={policy.destination} disabled={save.busy}
            set={destination => setPolicy({ ...policy, destination })} />
        : <SessionRestrictions policy={policy} original={draft?.original ?? saved} disabled={save.busy} set={setPolicy} />}
      {confirm && <Text variant="body-sm" tone="secondary">Confirm that this tracker belongs to the selected folder before using automatic management.</Text>}
      <div className={tracker.actions}>
        {conflict ? <Button type="button" size="sm" disabled={save.busy} onClick={() => setDraft(undefined)}>Discard edits and reload</Button>
          : <Button type="submit" size="sm" hierarchy="primary" disabled={!canSave || save.busy}>
              {confirm ? 'Confirm destination' : project ? 'Save destination' : 'Save restrictions'}
            </Button>}
      </div>
      {conflict && <Failure error="Project ticket settings changed while you were editing. Your edits have been kept." />}
      <Failure error={save.error} />
    </form>
  )
}

function sessionChoice({ rules }: TrackerPolicy) {
  if (trackerActions.every(action => rules[action] === undefined)) return 'inherit'
  if (trackerActions.every(action => rules[action] === 'ask')) return 'ask'
  if (trackerActions.every(action => rules[action] === 'deny')) return 'deny'
  return 'custom'
}

function SessionRestrictions({ policy, original, disabled, set }: {
  policy: TrackerPolicy; original: TrackerPolicy; disabled: boolean; set(policy: TrackerPolicy): void
}) {
  const choice = sessionChoice(policy)
  return <>
    <div className={styles.row}>
      <Text variant="body-emphasis-sm">Ticket actions</Text>
      <DropdownSelect name="Ticket actions" hierarchy="secondary" size="sm" disabled={disabled} value={choice}
        options={sessionChoice(original) === 'custom' ? [...sessionChoices, customChoice] : sessionChoices}
        onValueChange={next => {
          if (next === 'custom') set(original)
          else if (next === 'inherit') set({ rules: {} })
          else if (next === 'ask' || next === 'deny') set({
            rules: Object.fromEntries(trackerActions.map(action => [action, next])),
          })
        }} />
    </div>
    {choice === 'custom' && <Text variant="body-sm" tone="secondary">
      {trackerActions.flatMap(action => {
        const decision = policy.rules[action]
        return decision === 'ask' || decision === 'deny' ? [`${TRACKER_ACTIONS[action]} (${decision})`] : []
      }).join(' · ')}
    </Text>}
  </>
}

function DestinationEditor({ value, set, disabled }: {
  value?: TrackerDestination; set(value: TrackerDestination | undefined): void; disabled: boolean
}) {
  const name = useId()
  return <>
    <div className={styles.row}>
      <Text variant="body-sm">Project tracker</Text>
      <DropdownSelect name="Project tracker" options={kinds} hierarchy="secondary" size="sm" value={value?.kind ?? ''}
        disabled={disabled}
        onValueChange={(next) => {
          const kind = TRACKER_KINDS.find((choice) => choice === next)
          if (kind !== value?.kind) set(kind ? { kind, name: '' } : undefined)
        }} />
    </div>
    {value && <div className={tracker.destination}>
      <Text as="label" htmlFor={name} variant="body-sm">Destination</Text>
      <Input id={name} value={value.name} placeholder="Workspace and team or repository" required maxLength={160}
        disabled={disabled} onChange={(e) => set({ ...value, name: e.target.value })} />
    </div>}
  </>
}
