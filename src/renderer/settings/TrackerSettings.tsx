import { Button, DropdownSelect, HStack, Input, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { ShieldCheck } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import type { CliProvider } from '../../shared/types'
import { errorMessage } from '../../shared/errors'
import {
  isTrackerDecision, TRACKER_ACTIONS, TRACKER_DEFAULTS, TRACKER_KINDS, trackerActions,
  type TrackerBridge, type TrackerDestination, type TrackerPolicy, type TrackerScope,
} from '../../shared/trackerPermissions'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import styles from './Settings.module.css'
import tracker from './TrackerSettings.module.css'
import { useAction } from '../state/useAction'

const decisions = [
  { value: 'allow', label: 'Allow' },
  { value: 'ask', label: 'Ask' },
  { value: 'deny', label: 'Deny' },
]
const kinds = [{ value: '', label: 'No tracker' }, ...TRACKER_KINDS.map((kind) => ({ value: kind, label: kind }))]

function Failure({ error }: { error: string | null }) {
  return error ? <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text> : null
}

export function TrackerSettings({ bridge, chooseFolder }: { bridge: TrackerBridge; chooseFolder(): Promise<string | null> }) {
  const [folder, setFolder] = useState<string | null>(null)
  const folderPick = useAction()
  return (
    <VStack gap="padding-xl">
      <div className={styles.group}>
        <div className={styles.row}>
          <div className={styles.label}>
            <Text variant="body-emphasis-sm">{folder ? 'Project folder' : 'Global defaults'}</Text>
            {folder && <Text variant="body-sm" tone="secondary" className={tracker.path}>{folder}</Text>}
          </div>
          <HStack gap="gap-sm">
            {folder && <Button size="sm" hierarchy="ghost" onClick={() => setFolder(null)}>Global defaults</Button>}
            <Button size="sm" hierarchy="secondary" disabled={folderPick.busy} onClick={() => void folderPick.run(async () => {
              const chosen = await chooseFolder()
              if (chosen) setFolder(chosen)
            })}>Choose project folder…</Button>
          </HStack>
        </div>
        <Failure error={folderPick.error} />
      </div>
      <PolicyEditor key={folder ?? 'global'} bridge={bridge} scope={folder ? { folder } : null} />
    </VStack>
  )
}

export function TrackerSessionSettings({ bridge, provider, nativeRef }: { bridge: TrackerBridge; provider: CliProvider; nativeRef: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ShieldCheck />} aria-label="Session tracker permissions" title="Session tracker permissions" />
      </Dialog.Trigger>
      {open && <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${tracker.dialog}`}>
          <VStack gap="padding-lg" className={tracker.dialogBody}>
            <Dialog.Title asChild><Text as="h2" variant="heading-h3">Session tracker permissions</Text></Dialog.Title>
            <Dialog.Description asChild><Text variant="body-sm" tone="secondary">Require approval or deny an action for this session.</Text></Dialog.Description>
            <PolicyEditor key={`${provider}:${nativeRef}`} bridge={bridge} scope={{ provider, nativeRef }} onSaved={() => setOpen(false)} />
          </VStack>
        </Dialog.Content>
      </DialogPortal>}
    </Dialog.Root>
  )
}

function PolicyEditor({ bridge, scope, onSaved }: { bridge: TrackerBridge; scope: TrackerScope; onSaved?(): void }) {
  const [policy, setPolicy] = useState<TrackerPolicy | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    void bridge.policy(scope).then((value) => {
      if (active) setPolicy(value)
    }, (err: unknown) => {
      if (active) setError(errorMessage(err))
    })
    return () => { active = false }
  }, [bridge, scope])
  if (!policy) return error ? <Failure error={error} /> : <Text variant="body-sm" role="status">Loading permissions…</Text>
  return <PolicyForm bridge={bridge} scope={scope} initial={policy} onSaved={onSaved} />
}

function PolicyForm({ bridge, scope, initial, onSaved }: { bridge: TrackerBridge; scope: TrackerScope; initial: TrackerPolicy; onSaved?(): void }) {
  const [policy, setPolicy] = useState(initial)
  const [saved, setSaved] = useState(initial)
  const project = scope && 'folder' in scope
  const restricted = scope && 'nativeRef' in scope
  const options = [
    ...(scope ? [{ value: '', label: 'Inherit' }] : []),
    ...(restricted ? decisions.slice(1) : decisions),
  ]
  const save = useAction()
  const dirty = JSON.stringify(saved) !== JSON.stringify(policy)
  return (
    <form onSubmit={(e) => {
      e.preventDefault()
      void save.run(async () => {
        const next = await bridge.savePolicy(scope, policy, saved)
        setSaved(next)
        setPolicy(next)
        onSaved?.()
      })
    }}>
      <div className={styles.group}>
        {project && <DestinationEditor value={policy.destination} disabled={save.busy}
          set={(destination) => setPolicy((current) => ({ ...current, destination }))} />}
        {trackerActions.map((action) => (
          <div className={styles.row} key={action}>
            <Text variant="body-sm">{TRACKER_ACTIONS[action]}</Text>
            <DropdownSelect name={TRACKER_ACTIONS[action]}
              options={options} hierarchy="secondary" size="sm" disabled={save.busy}
              value={policy.rules[action] ?? (scope ? '' : TRACKER_DEFAULTS[action])}
              onValueChange={(value) => setPolicy((current) => {
                const rules = { ...current.rules }
                if (isTrackerDecision(value)) rules[action] = value
                else delete rules[action]
                return { ...current, rules }
              })} />
          </div>
        ))}
        <div className={styles.row}>
          <Text variant="body-sm" tone="secondary" className={styles.label}>
            {restricted ? 'These restrictions also apply to its side sessions.' : project
              ? 'Applies to sessions started in this folder.'
              : 'Standing permissions apply to configured project destinations. Provider connectors also apply their own approvals.'}
          </Text>
          <Button type="submit" size="sm" hierarchy="primary" disabled={!dirty || save.busy}>Save permissions</Button>
        </div>
        <Failure error={save.error} />
      </div>
    </form>
  )
}

function DestinationEditor({ value, set, disabled }: {
  value?: TrackerDestination; set(value: TrackerDestination | undefined): void; disabled: boolean
}) {
  const name = useId()
  return <>
    <div className={styles.row}>
      <Text variant="body-emphasis-sm">Project tracker</Text>
      <DropdownSelect name="Project tracker" options={kinds} hierarchy="secondary" size="sm" value={value?.kind ?? ''}
        disabled={disabled}
        onValueChange={(next) => {
          const kind = TRACKER_KINDS.find((choice) => choice === next)
          set(kind ? { kind, name: '' } : undefined)
        }} />
    </div>
    {value && <div className={styles.row}>
      <Text as="label" htmlFor={name} variant="body-sm">Destination</Text>
      <Input id={name} value={value.name} placeholder="Workspace and team or repository" required maxLength={160}
        disabled={disabled} onChange={(e) => set({ ...value, name: e.target.value })} />
    </div>}
  </>
}
