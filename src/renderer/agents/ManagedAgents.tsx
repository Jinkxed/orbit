import { calendarTemplate } from '../../shared/calendarAgent'
import { dayStorageKey, readDayLocal, type DayStorage } from '../plan/DayStorage'
import { objectSpans } from '../../shared/objectSpans'
import { housekeepingSetting } from '../../shared/housekeeping'
import { latestRead } from '../state/useBridgeRead'
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Button, HStack, Input, Text, Textarea, useDropdown, VStack } from '@orbit/design-system'
import { FileText, ArrowUpRight } from 'lucide-react'
import {
  HOSTS,
  ARCHIVE_AGENT_EFFECT,
  REVIEWER,
  hostChecks,
  unsupportedRequirements,
  setupText,
  parseAgentDefinition,
  parsePortableDefinition,
  type AgentDefinition,
  type PortableDefinition,
  type AgentDraft,
  type DraftList,
  type PortableBridge,
  type TestResult,
} from '../../shared/portableAgents'
import { errorMessage } from '../../shared/errors'
import type { OrbitBridge } from '../../shared/types'
import { MoreMenu } from '../MenuList'
import type { useInvestigation } from './FailureDetails'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { visibleReads } from '../state/visibleReads'
import { useAction } from '../state/useAction'
import styles from './ManagedAgents.module.css'
import { cronLabel, managedDaysLabel } from './ManagedScheduleFields'
import type { AgentTemplate } from './AgentTemplates'
import { updateAttention, type ManagedAttention } from './overview'
import { ManagedRunControls } from './ManagedRunControls'

/** A standalone exported definition goes to local review. Prose around an example is an interview. */
export function submittedDefinition(message: string) {
  const text = message.trim()
  const json = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text)?.[1]?.trim() ?? text
  if (!json.startsWith('{')) return
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    // A question can contain an example, including an invalid one. Truncated or repeated
    // exports without a question must stay local, even with escaped JSON property names.
    const first = objectSpans(json).next().value
    if (first && /^[\s,.:;!?–—-]*\p{L}/u.test(json.slice(first.length))) return
    const decoded = json.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    if (!/"schemaVersion"\s*:/.test(decoded)) return
    throw new Error('Check the JSON in the agent definition.')
  }
  if (raw && typeof raw === 'object' && Object.hasOwn(raw, 'schemaVersion')) return parsePortableDefinition(raw)
}

type Editing = { definition: PortableDefinition; current?: AgentDraft; imported?: true; template?: AgentTemplate }
type Panel = 'edit' | 'export' | 'hosts' | { history: AgentDraft[] }

export const scheduleLabel = (schedule: NonNullable<DraftList['localSchedules']>[string] | undefined) =>
  schedule === undefined ? 'Local draft' : schedule === null ? 'Schedule paused'
    : schedule.cron ? cronLabel(schedule.cron)
    : (schedule.cadence === 'custom' || schedule.cadence === 'weekdays' ? managedDaysLabel(schedule) : 'Daily') + ' at ' + schedule.time

type ManagedList = ReturnType<typeof useManagedList>
const emptyList: DraftList = { drafts: [], problems: [], model: null }

/** Navigation and the portfolio share one subscription. Only the open portfolio needs usage and turn coverage. */
export function useManagedList(bridge: Pick<OrbitBridge, 'portable' | 'onChange'> | undefined, details: boolean) {
  const api = bridge?.portable
  const onChange = bridge?.onChange
  const [list, setList] = useState<DraftList | null>(null)
  const [attention, setAttention] = useState<ManagedAttention>({})
  const refreshList = useRef<() => Promise<void>>()
  const detailed = useRef(details)
  const enter = useRef<() => void>()
  useEffect(() => {
    detailed.current = details
    if (details) enter.current?.()
    else setList(null)
  }, [details])
  useEffect(() => {
    if (!api || !onChange) return
    const reads = visibleReads()
    // Until the winning read lands it must include every pending id. A full refresh also
    // discovers new bindings and dominates any patches requested while it is in flight.
    let full = true
    let scheduleChanged = false
    // A hidden invalidation queues a read without starting it. An older reply must not
    // clear its dirty IDs (including a second change to the same agent) or full refresh.
    let queued = false
    const request = () => {
      queued = true
      reads.request(reread)
    }
    const dirty = new Set<string>()
    const linked = new Map<string, string>()
    let calendarProposals: string[] = []
    let configured = new Set<string>()
    const { reread, refresh, dispose } = latestRead(async () => {
      queued = false
      const ids = full ? undefined : [...dirty]
      const metrics = detailed.current
      const next = !metrics ? await api.list(ids, 'status') : ids ? await api.list(ids) : await api.list()
      return { ids, next, metrics }
    }, ({ ids, next, metrics }) => {
      if (queued) return
      if (!ids) configured = new Set(Object.keys(next.portfolio ?? {}))
      if (!ids || next.calendarDuplicates) calendarProposals = next.calendarDuplicates?.candidates ?? []
      const patchSchedule = scheduleChanged
      scheduleChanged = false
      full = false
      dirty.clear()
      setAttention(previous => updateAttention(previous, next, ids))
      // Only a detailed read can populate the portfolio and its usage links.
      if (!metrics || !detailed.current) return
      if (!ids) linked.clear()
      else {
        const changed = new Set(ids)
        for (const [run, id] of linked) if (changed.has(id)) linked.delete(run)
      }
      for (const [id, agent] of Object.entries(next.portfolio ?? {})) {
        for (const attempt of agent.history) {
          if (attempt.runId && (attempt.outcome === 'handed_off' || attempt.outcome === 'completed')) linked.set(attempt.runId, id)
        }
      }
      if (!ids) setList(next)
      else setList(prev => prev && ({
        ...prev, ...(next.calendarDuplicates && { calendarDuplicates: next.calendarDuplicates }),
        portfolio: { ...prev.portfolio, ...next.portfolio },
        ...(patchSchedule && { localSchedules: { ...prev.localSchedules, ...next.localSchedules } }),
      }))
    }, (err) => {
      if (queued) return
      full = true
      if (detailed.current) setList(prev => ({ ...(prev ?? emptyList), problems: ["Couldn't read Orbit Managed agents: " + errorMessage(err)] }))
    })
    const off = onChange((event) => {
      if (event.kind === 'portable' && event.archivedId) {
        const id = event.archivedId
        configured.delete(id)
        setAttention(previous => {
          const next = { ...previous }
          delete next[id]
          return next
        })
        setList(prev => prev && ({ ...prev, drafts: prev.drafts.filter(d => d.id !== id) }))
      }
      if (event.kind === 'sessions') {
        // Settled attempts matter everywhere. The open portfolio also needs the linked runs' usage.
        const ids = event.settledAgentIds?.filter(id => configured.has(id)) ?? []
        if (detailed.current && linked.size) {
          if (!event.runIds) ids.push(...linked.values())
          else for (const run of event.runIds) {
            const id = linked.get(run)
            if (id) ids.push(id)
          }
        }
        if (!ids.length) return
        for (const id of ids) dirty.add(id)
      } else if (event.kind === 'portable' && event.configuredId && configured.has(event.configuredId)) {
        scheduleChanged = true
        dirty.add(event.configuredId)
        // Re-evaluate only the unbound proposals on adoption or reconfiguration, never on pause.
        if (event.calendar) for (const id of calendarProposals) dirty.add(id)
      } else if (event.kind === 'managed' && event.agentId) {
        if (!configured.has(event.agentId)) return
        dirty.add(event.agentId)
      } else if (event.kind === 'managed-coverage') {
        if (!detailed.current) return
        const known = event.agentIds.filter(id => configured.has(id))
        if (!known.length) return
        for (const id of known) dirty.add(id)
      } else if (event.kind === 'portable' || (detailed.current && event.kind === 'settings' && housekeepingSetting(event.key)) ||
          (event.kind === 'managed' && configured.size)) full = true
      else return
      request()
    })
    enter.current = () => {
      full = true
      request()
    }
    refreshList.current = () => {
      full = true
      return refresh()
    }
    request()
    return () => {
      reads.dispose()
      dispose()
      enter.current = undefined
      refreshList.current = undefined
      off()
    }
  }, [api, onChange])
  return { list: list ?? emptyList, loading: !!api && !list, attention, refresh: () => refreshList.current?.() }
}

export function useManagedAgents(
  bridge: Pick<OrbitBridge, 'portable' | 'onChange' | 'calendarAgent'> | undefined,
  openRun: (id: string) => void,
  shared: ManagedList | undefined,
  exitRef: Ref<(after?: () => void) => void>,
  blockedRef?: Ref<boolean>,
  investigation?: ReturnType<typeof useInvestigation>,
) {
  const api = bridge?.portable
  const onChange = bridge?.onChange
  const [editing, setEditing] = useState<Editing | null>(null)
  const local = useManagedList(shared ? undefined : bridge, true)
  const source = shared ?? local
  const { list } = source
  useEffect(() => {
    if (!editing?.current || !onChange) return
    return onChange(event => {
      if (event.kind === 'portable' && event.archivedId === editing.current?.id) setEditing(null)
    })
  }, [editing, onChange])
  const refreshRun = useRef<() => Promise<void>>(null)
  const refresh = async () => {
    await Promise.all([source.refresh(), refreshRun.current?.()])
  }
  const edit = useCallback((draft: AgentDraft) => setEditing({ definition: draft.definition, current: draft }), [])
  const model = list.model
  // The draft and its schedule may both contain unsaved edits. Keep the editor pinned to its base
  // revision and make a change in another window visible without silently replacing either form.
  const current = editing?.current
  const latest = current && list.drafts.find((draft) => draft.id === current.id)
  return {
    list, loading: source.loading, refresh, edit,
    errors: list.problems,
    name: editing?.definition.name,
    review(definition: PortableDefinition) {
      if (editing) throw new Error('Close the editor before importing another agent.')
      setEditing({ definition, imported: true })
    },
    chooseTemplate: (template: AgentTemplate) => setEditing({
      template,
      definition: { schemaVersion: 2, name: template.name, instructions: template.instructions },
    }),
    editor: editing && api && onChange && (
      <section aria-label="Edit agent" className={styles.frame} key={current?.id}>
        {current && latest && latest.revision !== current.revision && (
          <Text variant="body-sm" role="alert" tone="system-destructive">
            Revision {latest.revision} is available. Close and reopen this agent to load it. Your edits are still here.
          </Text>
        )}
        <DraftEditor calendar={bridge?.calendarAgent} api={api} model={model} editing={editing} onChange={onChange} openRun={openRun} refreshRun={refreshRun}
          snapshot={current && list.portfolio?.[current.id]} investigation={investigation}
          exitRef={exitRef} blockedRef={blockedRef} installed={edit} close={() => setEditing(null)} />
      </section>
    ),
  }
}

function DraftEditor({
  calendar,
  api,
  model,
  editing,
  onChange,
  openRun,
  refreshRun,
  installed,
  snapshot, investigation,
  exitRef,
  blockedRef,
  close,
}: {
  api: PortableBridge
  model: string | null
  editing: Editing
  calendar?: OrbitBridge['calendarAgent']
  onChange: OrbitBridge['onChange']
  openRun?: (id: string) => void
  refreshRun: Ref<() => Promise<void>>
  snapshot?: NonNullable<DraftList['portfolio']>[string]
  investigation?: ReturnType<typeof useInvestigation>
  installed: (draft: AgentDraft) => void
  exitRef: Ref<(after?: () => void) => void>
  blockedRef?: Ref<boolean>
  close: () => void
}) {
  const [d, set] = useState(editing.definition)
  const { template } = editing
  const initialScope = template?.initialScope ?? ''
  const [scope, setScope] = useState(initialScope)
  const [panel, show] = useState<Panel>('edit')
  const [preview, setPreview] = useState<{ model: string; results: TestResult[] } | null>(null)
  const results = preview?.model === model ? preview.results : []
  const menu = useDropdown()
  const [archiving, setArchiving] = useState(false)
  const [discard, setDiscard] = useState<'close' | { after?: () => void } | false>(false)
  const [scheduleDirty, setScheduleDirty] = useState(false)
  const { busy, error, run } = useAction()
  const current = editing.current
  const imported = editing.imported || current?.imported
  const managed = current?.definition.schemaVersion === 2 && !imported ? api.managed : undefined
  const previous = current && { id: current.id, revision: current.revision }
  const supported = d.schemaVersion === 1 && !unsupportedRequirements(d).length
  const changed = !!editing.imported || JSON.stringify(d) !== JSON.stringify(editing.definition)
  const unsaved = changed || scope !== initialScope || scheduleDirty
  useImperativeHandle(blockedRef, () => busy || unsaved, [busy, unsaved])
  const leave = (after?: () => void) => {
    close()
    after?.()
  }
  useImperativeHandle(exitRef, () => after => {
    if (busy) return
    if (unsaved) setDiscard({ after })
    else leave(after)
  })
  function update(next: PortableDefinition) {
    set(next)
    setPreview(null)
    setDiscard(false)
  }
  const updateExample = (i: number, input: string) =>
    d.schemaVersion === 1 && update({ ...d, examples: d.examples.map((e, j) => (i === j ? { ...e, input } : e)) })
  const enableCalendar = calendar && template === calendarTemplate && !unsaved
  const ready = (!template || scope.trim()) && d.name.trim() && d.instructions.trim() && (d.schemaVersion === 2 || d.examples.every((e) => e.input.trim()))
  const save = async () => {
    if (enableCalendar) {
      const data = readDayLocal<DayStorage | null>(dayStorageKey, null)
      const active = data?.accounts.find(item => item.key === data.active)
      if (data?.accounts.length && !active) throw new Error('Select a calendar account in Plan before enabling sync.')
      if (active?.offline) throw new Error('Allow calendar imports in Plan before enabling sync.')
      await calendar.enable(active?.key)
      close()
    } else if (template) {
      const instructions = template.formatInstructions?.(scope.trim(), d.instructions) ??
        ('Sources and scope: ' + scope.trim() + '\n\n' + d.instructions)
      if (instructions.length > 12000) throw new Error('Shorten the instructions or scope to fit the draft.')
      installed(await api.save(parsePortableDefinition({ schemaVersion: 2, name: d.name, instructions })))
    } else {
      const saved = await api.save(d, previous, imported)
      if (managed) {
        update(saved.definition)
        installed(saved)
      } else close()
    }
  }
  const feedback = (
    <>
      {busy && <span role="status">Working…</span>}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </>
  )
  const saveActions = (
    <>
      {(!current || changed) && <Button hierarchy="primary" size="sm" disabled={!enableCalendar && !ready} onClick={() => void run(save)}>
        {enableCalendar ? 'Enable Calendar Agent' : template ? 'Install as draft' : 'Save draft'}
      </Button>}
      <Button hierarchy="ghost" onClick={() => (unsaved && discard !== 'close' ? setDiscard('close') : close())}>
        {discard === 'close' ? 'Discard changes' : unsaved ? 'Cancel' : template ? 'Back to templates' : 'Close'}
      </Button>
    </>
  )
  const toolbar = (
    <div className={styles.toolbar}>
      {saveActions}
      {d.schemaVersion === 1 && (
        <Button
          hierarchy="secondary"
          disabled={!ready}
          onClick={() =>
            void run(async () => {
              parseAgentDefinition(d)
              show('hosts')
            })
          }
        >
          Compare hosts
        </Button>
      )}
      {current && previous ? <>
        <MoreMenu text={current.definition.name} label="Agent actions" dropdown={menu} items={[
          { label: 'Export', disabled: !ready, onSelect: () => show('export') },
          { label: 'History', onSelect: () => void run(async () => {
            show({ history: await api.history(current.id) })
          }) },
          { label: 'Duplicate', disabled: !ready, onSelect: () => void run(async () => {
            await api.save({ ...d, name: d.name.slice(0, 93) + ' (copy)' }, undefined, imported)
            if (!unsaved) close()
          }) },
          { label: 'Archive', onSelect: () => setArchiving(true) },
        ]} />
        <Dialog.Root open={archiving} onOpenChange={setArchiving}>
          {archiving && <ArchiveConfirm name={current.definition.name} changed={unsaved} restoreFocus={menu.close} archive={() => api.archive(previous)} />}
        </Dialog.Root>
      </> : <Button hierarchy="ghost" disabled={!ready} onClick={() => show('export')}>Export</Button>}
    </div>
  )
  return (
    <fieldset className={styles.editor} disabled={busy} data-plan={panel === 'edit' && d.schemaVersion === 2 || undefined}>
      {discard && discard !== 'close' && <DiscardConfirm keep={() => setDiscard(false)} discard={() => leave(discard.after)} />}
      {panel === 'edit' ? (
        <>
          <div className={styles.draft}>
            {managed ? <div className={styles.header}>
              <Input aria-label="Name" placeholder="Agent name" value={d.name} maxLength={100} onChange={e => update({ ...d, name: e.target.value })} />
              {toolbar}
            </div> : <>
              <span className={styles.draftTitle}>
                <FileText size={15} aria-hidden />
                <span>
                  {current ? 'Revision ' + current.revision + ' · ' : ''}{template ? 'Agent template' : imported ? 'Imported reference' : 'Local draft'}
                  {d.schemaVersion === 1 && ' · Requests a private report and no external writes'}
                </span>
              </span>
              <label>
                Name
                <Input autoFocus={editing.imported} value={d.name} maxLength={100} onChange={(e) => update({ ...d, name: e.target.value })} />
              </label>
            </>}
            {d.schemaVersion === 1 && (
              <div>
                When <strong>{d.on[0].event === REVIEWER.on[0].event ? 'a GitHub pull request opens' : d.on[0].event}</strong> ·{' '}
                {d.continuity === 'independent' ? 'Independent runs' : 'Requires persistent memory'}
              </div>
            )}
            {template && (
              <label>
                Sources and scope
                <Input value={scope} required maxLength={1000} placeholder="For example, weekly notes in the project folder"
                  onChange={e => { setScope(e.target.value); setDiscard(false) }} />
              </label>
            )}
            <label className={styles.prompt}>
              {managed ? <strong className={styles.heading}><FileText size={16} aria-hidden />Instructions</strong> : 'Instructions'}
              <Textarea
                className={styles.instructions}
                rows={4}
                value={d.instructions}
                maxLength={template ? 10900 : 12000}
                onChange={(e) => update({ ...d, instructions: e.target.value })}
              />
            </label>
            {d.schemaVersion === 1 && (
              <>
                <div className={styles.actions}>
                  <strong>Examples</strong>
                  {['flag', 'no_finding'].map((expect) => (
                    <Button
                      key={expect}
                      hierarchy="ghost"
                      disabled={d.examples.length >= 8}
                      onClick={() => update({ ...d, examples: [...d.examples, { input: '', expect }] })}
                    >
                      {expect === 'flag' ? '+ Flag' : '+ No finding'}
                    </Button>
                  ))}
                </div>
                {d.examples.map(({ input, expect }, i) => (
                  <div key={i}>
                    <div className={styles.example}>
                      <span>{expect === 'no_finding' ? 'No finding' : expect === 'flag' ? 'Flag' : expect}</span>
                      <Textarea
                        rows={input.includes('\n') ? 5 : 2}
                        aria-label={'Example ' + (i + 1)}
                        value={input}
                        maxLength={3000}
                        onChange={(e) => updateExample(i, e.target.value)}
                      />
                      <Button
                        hierarchy="ghost"
                        onClick={() => update({ ...d, examples: d.examples.filter((_, j) => i !== j) })}
                      >
                        Remove
                      </Button>
                    </div>
                    {results[i] && (
                      <div className={styles.result}>
                        {results[i].actual === expect ? 'Matched' : 'Mismatch'} · {results[i].actual} — {results[i].reason}
                      </div>
                    )}
                  </div>
                ))}
                {model && d.examples.length > 0 && supported && (
                  <div className={styles.actions}>
                    <Button
                      hierarchy="secondary"
                      disabled={!ready}
                      onClick={() =>
                        void run(async () => {
                          setPreview(null)
                          setPreview({ model, results: await api.preview(d, model) })
                        })
                      }
                    >
                      Test examples
                    </Button>
                    <span>
                      Review the text for private details. Testing sends instructions and example inputs to {model} and uses your plan.
                    </span>
                  </div>
                )}
              </>
            )}
            {!template && !managed && toolbar}
          </div>
          {template && (
            <aside className={styles.execution} aria-label="Template setup">
              {enableCalendar ? <>
                <strong>Sync with Plan</strong>
                <span>Start now and every hour using existing read access. Plan reuses its Calendar Agent. Editing this template creates a separate draft.</span>
              </> : <>
                <strong>Required sources and scope</strong>
                <span>{template.scope} {template.formatInstructions
                  ? 'Orbit includes your scope and read-only instructions in the draft.'
                  : 'Your scope becomes the first line of the draft.'} Leave out credentials.</span>
                <strong>After installation</strong>
                <span>Choose a project folder and model. Check source access and Auto permissions before approving. Instructions alone cannot limit access. You decide when to run or schedule.</span>
              </>}
              <strong>Check your first report</strong>
              <span>{template.review}</span>
              <div className={styles.toolbar}>{saveActions}</div>
              {feedback}
            </aside>
          )}
        </>
      ) : (
        <div className={styles.draft}>
          <div className={styles.actions}>
            <Button hierarchy="secondary" onClick={() => show('edit')}>
              Back to draft
            </Button>
            <strong>{d.name}</strong>
          </div>
          {panel === 'hosts' && d.schemaVersion === 1 && <HostComparison api={api} d={d} run={run} />}
          {panel === 'export' && (
            <>
              <span>
                Review the text for private details before sharing. Teammates import their own draft. No account, subscription or
                revision history is included.
              </span>
              <pre>{JSON.stringify(d, null, 2)}</pre>
              <Button
                onClick={() =>
                  void run(async () => {
                    if (await api.exportFile(d)) show('edit')
                  })
                }
              >
                Save JSON file
              </Button>
            </>
          )}
          {typeof panel === 'object' &&
            panel.history.map((h) => (
              <details key={h.revision}>
                <summary>
                  Revision {h.revision} · {new Date(h.updatedAt).toLocaleString()}
                </summary>
                <pre>{JSON.stringify(h.definition, null, 2)}</pre>
                <Button
                  hierarchy="secondary"
                  onClick={() => {
                    update(h.definition)
                    show('edit')
                  }}
                >
                  Use in editor
                </Button>
              </details>
            ))}
        </div>
      )}
      {current && managed && (
        <ManagedRunControls api={managed} id={current.id} revision={current.revision} instructions={d.instructions}
          hidden={panel !== 'edit'} snapshot={snapshot} investigation={investigation}
          changed={changed} onChange={onChange} openRun={openRun} refreshRef={refreshRun} onDirty={setScheduleDirty} />
      )}
      {!template && feedback}
    </fieldset>
  )
}

function DiscardConfirm({ keep, discard }: { keep(): void; discard(): void }) {
  const opener = useRef(document.activeElement)
  return (
    <Dialog.Root open onOpenChange={keep}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content
          className={`${dialog.content} ${dialog.confirm}`}
          onCloseAutoFocus={(event) => {
            if (opener.current instanceof HTMLElement && opener.current.isConnected) {
              event.preventDefault()
              opener.current.focus()
            }
          }}
        >
          <VStack gap="padding-2xl">
            <Dialog.Title asChild><Text variant="heading-h3" as="h2">Discard changes?</Text></Dialog.Title>
            <Dialog.Description asChild>
              <Text variant="body-sm">Leaving the editor will discard your unsaved changes.</Text>
            </Dialog.Description>
            <HStack gap="gap-lg" justify="end">
              <Dialog.Close asChild><Button hierarchy="ghost">Keep editing</Button></Dialog.Close>
              <Button hierarchy="primary" onClick={discard}>Discard changes</Button>
            </HStack>
          </VStack>
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}

function ArchiveConfirm({ name, changed, archive, restoreFocus }: { name: string; changed: boolean; archive(): Promise<void>; restoreFocus(): void }) {
  const { busy, error, run } = useAction()
  return (
    <DialogPortal>
      <Dialog.Overlay className={dialog.overlay} />
      <Dialog.Content
        className={`${dialog.content} ${dialog.confirm}`}
        onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}
        onEscapeKeyDown={(e) => busy && e.preventDefault()}
        onPointerDownOutside={(e) => busy && e.preventDefault()}
      >
        <VStack gap="padding-2xl">
          <Dialog.Title asChild>
            <Text variant="heading-h3" as="h2" className={styles.name}>Archive {name}?</Text>
          </Dialog.Title>
          <Dialog.Description asChild>
            <Text variant="body-sm">
              {ARCHIVE_AGENT_EFFECT}{changed && ' Unsaved changes will be lost.'}
            </Text>
          </Dialog.Description>
          {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
          <HStack gap="gap-lg" justify="end">
            <Dialog.Close asChild>
              <Button hierarchy="ghost" disabled={busy}>Cancel</Button>
            </Dialog.Close>
            <Button hierarchy="primary" disabled={busy} onClick={() => void run(archive)}>Archive agent</Button>
          </HStack>
        </VStack>
      </Dialog.Content>
    </DialogPortal>
  )
}

function HostComparison({ api, d, run }: { api: PortableBridge; d: AgentDefinition; run: ReturnType<typeof useAction>['run'] }) {
  const [repo, setRepo] = useState('')
  const [copied, setCopied] = useState(false)
  const validRepo = /^[\w-]+\/[\w.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo)
  const supported = !unsupportedRequirements(d).length
  const text = validRepo && supported ? setupText(d, repo) : ''
  return (
    <>
      <strong>{supported ? 'Needs verification' : 'Unsupported requirements'} · No subscription created</strong>
      <div>These are setup instructions. Orbit has not checked your provider accounts.</div>
      <div>
        Required access ·{' '}
        {supported
          ? 'Read the pull request, diff and repository at the reviewed commit.'
          : Object.entries(d.requires)
              .map(([k, v]) => k + ' — ' + v.join(', '))
              .join(' · ')}
      </div>
      {(Object.keys(HOSTS) as Array<keyof typeof HOSTS>).map((host) => (
        <div className={styles.host} key={host}>
          <strong>{HOSTS[host]}</strong>
          {hostChecks(d, host).map((issue) => (
            <div key={issue}>{issue}</div>
          ))}
          <Button hierarchy="secondary" endIcon={<ArrowUpRight />} onClick={() => void run(() => api.openHost(host))}>
            Open {HOSTS[host]}
          </Button>
        </div>
      ))}
      {supported ? (
        <>
          <label>
            GitHub repository
            <Input
              value={repo}
              placeholder="owner/repository"
              maxLength={150}
              onChange={(e) => {
                setRepo(e.target.value)
                setCopied(false)
              }}
            />
          </label>
          <div>
            Each new PR can use your plan. Instructions alone cannot restrict permissions. Verify the account, PR-open filter,
            read-only access, private results and usage limits before enabling in the provider. Orbit cannot confirm or stop a manually
            created subscription.
          </div>
          {validRepo && (
            <>
              <strong>Review before copying. Remove any requests to post, change data or remember prior runs.</strong>
              <pre>{text}</pre>
              <Button
                onClick={() =>
                  void run(async () => {
                    await navigator.clipboard.writeText(text)
                    setCopied(true)
                  })
                }
              >
                {copied ? 'Copied' : 'Copy instructions'}
              </Button>
            </>
          )}
        </>
      ) : (
        <strong>Keep as a local draft</strong>
      )}
    </>
  )
}
