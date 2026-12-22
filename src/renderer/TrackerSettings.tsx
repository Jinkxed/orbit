import { Button, DropdownSelect, HStack, Input, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { ShieldCheck } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import type { CliProvider } from '../shared/types'
import { errorMessage } from '../shared/errors'
import {
  isTrackerDecision, TRACKER_ACTIONS, TRACKER_DEFAULTS, TRACKER_KINDS, trackerActions,
  type LinearStatuses, type TrackerBridge, type TrackerConnection, type TrackerDestination, type TrackerPolicy, type TrackerScope,
} from '../shared/trackerPermissions'
import { DialogPortal } from './DialogPortal'
import dialog from './dialog.module.css'
import styles from './Settings.module.css'
import tracker from './TrackerSettings.module.css'
import { useAction } from './state/useAction'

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
      <NativeConnection bridge={bridge} />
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
        {project && <DestinationEditor bridge={bridge} value={policy.destination} disabled={save.busy}
          set={(destination) => setPolicy((current) => ({ ...current, destination }))} />}
        {trackerActions.map((action) => (
          <div className={styles.row} key={action}>
            <Text variant="body-sm">{TRACKER_ACTIONS[action]}</Text>
            <DropdownSelect name={TRACKER_ACTIONS[action]}
              options={action === 'cost' || action === 'sides' ? options.filter((option) => option.value !== 'ask') : options} hierarchy="secondary" size="sm" disabled={save.busy}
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
              ? 'Applies to sessions started in this folder. Automatic estimates require Allow for comments and cost before ticket creation and through completion.'
              : 'Standing permissions apply to configured project destinations. Provider connectors also apply their own approvals.'}
          </Text>
          <Button type="submit" size="sm" hierarchy="primary" disabled={!dirty || save.busy}>Save permissions</Button>
        </div>
        <Failure error={save.error} />
      </div>
    </form>
  )
}

function DestinationEditor({ bridge, value, set, disabled }: {
  bridge: TrackerBridge; value?: TrackerDestination; set(value: TrackerDestination | undefined): void; disabled: boolean
}) {
  const [team, setTeam] = useState(value?.linear?.team ?? '')
  const [choices, setChoices] = useState<LinearStatuses | null>(null)
  const lookup = useAction()
  const name = useId()
  const teamId = useId()
  return <>
    <div className={styles.row}>
      <Text variant="body-emphasis-sm">Project tracker</Text>
      <DropdownSelect name="Project tracker" options={kinds} hierarchy="secondary" size="sm" value={value?.kind ?? ''}
        disabled={disabled || lookup.busy}
        onValueChange={(next) => {
          const kind = TRACKER_KINDS.find((choice) => choice === next)
          set(kind ? { kind, name: '' } : undefined)
          setChoices(null)
          setTeam('')
        }} />
    </div>
    {value && <>
      <div className={styles.row}>
        <Text as="label" htmlFor={name} variant="body-sm">Destination</Text>
        <Input id={name} value={value.name} placeholder="Workspace and team or repository" required maxLength={160}
          disabled={disabled || lookup.busy} onChange={(e) => set({ ...value, name: e.target.value })} />
      </div>
      {value.kind === 'Linear' && <>
        <div className={styles.row}>
          <div className={styles.label}>
            <Text as="label" htmlFor={teamId} variant="body-sm">Native Linear team UUID</Text>
            <Text variant="body-sm" tone="secondary">Copy the team UUID in Linear to enable native creation and completion.</Text>
          </div>
          <HStack gap="gap-sm" className={tracker.fields}>
            <Input id={teamId} value={team} disabled={disabled || lookup.busy} autoComplete="off"
              onChange={(e) => {
                setTeam(e.target.value)
                setChoices(null)
                if (value.linear) set({ kind: value.kind, name: value.name })
              }} />
            <Button size="sm" hierarchy="secondary" disabled={disabled || lookup.busy || !team.trim()}
              onClick={() => void lookup.run(async () => setChoices(await bridge.completedStates(team.trim())))}>Load statuses</Button>
          </HStack>
        </div>
        {choices && <div className={styles.row}>
          <Text variant="body-sm">{choices.team} completed status</Text>
          <DropdownSelect name="Completed status" hierarchy="secondary" size="sm" disabled={disabled || lookup.busy}
            value={value.linear?.completed ?? ''}
            options={[{ value: '', label: 'Choose a status' }, ...choices.statuses.map((status) => ({ value: status.id, label: status.name }))]}
            onValueChange={(completed) => set({
              kind: value.kind, name: value.name || choices.team,
              ...(completed ? { linear: { team: team.trim().toLowerCase(), completed } } : {}),
            })} />
        </div>}
        {value.linear && <Text variant="body-sm" tone="secondary">Native Linear destination configured.</Text>}
        <Failure error={lookup.error} />
      </>}
    </>}
  </>
}

function NativeConnection({ bridge }: { bridge: TrackerBridge }) {
  const [connection, setConnection] = useState<TrackerConnection | null>(null)
  const [key, setKey] = useState('')
  const [loaded, setLoaded] = useState(false)
  const action = useAction()
  const run = action.run
  useEffect(() => { void run(async () => { setConnection(await bridge.connection()); setLoaded(true) }) }, [bridge, run])
  return (
    <div className={styles.group}>
      <div className={styles.row}>
        <div className={styles.label}>
          <Text variant="body-emphasis-sm">Native Linear connection</Text>
          <Text variant="body-sm" tone="secondary">{connection ? `${connection.workspace} · ${connection.account}` :
            'Use a team-scoped personal API key with permission to read, create and update issues, and create comments.'}</Text>
        </div>
        {connection ? (
          <Button hierarchy="secondary" size="sm" disabled={action.busy}
            onClick={() => void run(async () => { await bridge.disconnect(); setConnection(null) })}>Disconnect</Button>
        ) : loaded && (
          <form className={tracker.fields} onSubmit={(e) => {
            e.preventDefault()
            void run(async () => { setConnection(await bridge.connect(key)); setKey('') })
          }}>
            <Input type="password" aria-label="Linear personal API key" value={key} autoComplete="off" spellCheck={false}
              onChange={(e) => setKey(e.target.value)} disabled={action.busy} />
            <Button type="submit" hierarchy="secondary" size="sm" disabled={action.busy || !key.trim()}>Connect Linear</Button>
          </form>
        )}
      </div>
      <Failure error={action.error} />
    </div>
  )
}
