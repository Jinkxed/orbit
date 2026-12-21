import { latestRead } from '../state/useBridgeRead'
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Button, HStack, Input, Text, Textarea, VStack } from '@orbit/design-system'
import { Archive, ChevronRight, FileUp, Plus, GitPullRequest, FileText, ArrowUpRight, Orbit } from 'lucide-react'
import {
  HOSTS,
  MANAGED_AGENTS_LABEL,
  ARCHIVE_AGENT_EFFECT,
  REVIEWER,
  hostChecks,
  unsupportedRequirements,
  setupText,
  parseAgentDefinition,
  type AgentDefinition,
  type PortableDefinition,
  type AgentDraft,
  type DraftList,
  type PortableBridge,
  type TestResult,
} from '../../shared/portableAgents'
import { errorMessage } from '../../shared/errors'
import type { OrbitBridge } from '../../shared/types'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import boardStyles from '../board/Board.module.css'
import agentsStyles from './Agents.module.css'
import { ColumnHead } from '../board/status'
import { useAction } from '../state/useAction'
import styles from './ManagedAgents.module.css'
import { cronLabel, managedDaysLabel } from './ManagedScheduleFields'
import { ManagedRunControls } from './ManagedRunControls'

type Editing = { definition: PortableDefinition; current?: AgentDraft; imported?: true }
type Panel = 'edit' | 'history' | 'export' | 'hosts'

const scheduleLabel = (schedule: NonNullable<DraftList['localSchedules']>[string] | undefined) =>
  schedule === undefined ? 'Local draft' : schedule === null ? 'Schedule paused'
    : schedule.cron ? cronLabel(schedule.cron)
    : (schedule.cadence === 'custom' || schedule.cadence === 'weekdays' ? managedDaysLabel(schedule) : 'Daily') + ' at ' + schedule.time

export function ManagedAgents({
  api,
  onChange,
  onNew,
  openRun,
  refreshRef,
}: {
  api: PortableBridge
  onChange: OrbitBridge['onChange']
  onNew: (() => void) | undefined
  openRun?: (id: string) => void
  refreshRef?: Ref<() => Promise<void>>
}) {
  const [list, setList] = useState<DraftList>({ drafts: [], problems: [], model: null })
  const [editing, setEditing] = useState<Editing | null>(null)
  const { busy, error, run } = useAction()
  const refreshList = useRef<() => Promise<void>>()
  const refreshRun = useRef<() => Promise<void>>(null)
  useImperativeHandle(refreshRef, () => async () => {
    await Promise.all([refreshList.current?.(), refreshRun.current?.()])
  }, [])
  useEffect(() => {
    const { reread, refresh, dispose } = latestRead(() => api.list(), setList, (err) => {
      setList((prev) => ({ ...prev, problems: ["Couldn't read Orbit Managed agents: " + errorMessage(err)] }))
    })
    const off = onChange((event) => {
      if (event.kind === 'portable' && event.archivedId) {
        setEditing((edit) => edit?.current?.id === event.archivedId ? null : edit)
        setList((prev) => ({ ...prev, drafts: prev.drafts.filter((d) => d.id !== event.archivedId) }))
      }
      if (event.kind === 'portable' || event.kind === 'settings') void reread()
    })
    refreshList.current = refresh
    void reread()
    return () => {
      dispose()
      refreshList.current = undefined
      off()
    }
  }, [api, onChange])
  const model = list.model
  // The draft and its schedule may both contain unsaved edits. Keep the editor pinned to its base
  // revision and make a change in another window visible without silently replacing either form.
  const current = editing?.current
  const latest = current && list.drafts.find((draft) => draft.id === current.id)
  return (
    <section aria-label={MANAGED_AGENTS_LABEL} className={agentsStyles.section}>
      <ColumnHead
        className={agentsStyles.columnHead}
        icon={<Orbit size={14} color="var(--fg-accent-lilac)" aria-hidden />}
        label={MANAGED_AGENTS_LABEL}
        count={list.drafts.length}
        action={
          !editing &&
          onNew && (
            <span className={styles.actions}>
              <Button hierarchy="primary" startIcon={<Plus />} disabled={busy} onClick={onNew}>
                New agent
              </Button>
              <Button
                hierarchy="ghost"
                startIcon={<FileUp />}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const d = await api.importFile()
                    if (d) setEditing({ definition: d, imported: true })
                  })
                }
              >
                Import
              </Button>
            </span>
          )
        }
      />
      {list.problems.map((p) => (
        <Text variant="body-sm" role="alert" tone="system-destructive" key={p}>
          {p}
        </Text>
      ))}
      {!editing && error && (
        <Text variant="body-sm" role="alert" tone="system-destructive">
          {error}
        </Text>
      )}
      {current && latest && latest.revision !== current.revision && (
        <Text variant="body-sm" role="alert" tone="system-destructive">
          Revision {latest.revision} is available. Close and reopen this agent to load it. Your edits are still here.
        </Text>
      )}
      {editing ? (
        <DraftEditor api={api} model={model} editing={editing} onChange={onChange} openRun={openRun} refreshRun={refreshRun} close={() => setEditing(null)} />
      ) : (
        list.drafts.map((d) => (
          <button
            type="button"
            key={d.id}
            className={styles.item}
            onClick={() => setEditing({ definition: d.definition, current: d })}
          >
            <span className={boardStyles.band}>
              {d.definition.schemaVersion === 2 ? <FileText size={15} aria-hidden /> : <GitPullRequest size={15} aria-hidden />}
              <Text variant="body-emphasis-sm" as="span" className={styles.name}>
                {d.definition.name}
              </Text>
              <ChevronRight size={14} aria-hidden />
            </span>
            <span className={boardStyles.foot}>
              {d.definition.schemaVersion === 1 && (
                <span>{d.definition.on[0].event === REVIEWER.on[0].event ? 'On PR open' : d.definition.on[0].event} · </span>
              )}
              <span>{scheduleLabel(list.localSchedules?.[d.id])} · r{d.revision}</span>
            </span>
          </button>
        ))
      )}
    </section>
  )
}

function DraftEditor({
  api,
  model,
  editing,
  onChange,
  openRun,
  refreshRun,
  close,
}: {
  api: PortableBridge
  model: string | null
  editing: Editing
  onChange: OrbitBridge['onChange']
  openRun?: (id: string) => void
  refreshRun: Ref<() => Promise<void>>
  close: () => void
}) {
  const [d, set] = useState(editing.definition)
  const [panel, show] = useState<Panel>('edit')
  const [history, setHistory] = useState<AgentDraft[]>([])
  const [preview, setPreview] = useState<{ model: string; results: TestResult[] } | null>(null)
  const results = preview?.model === model ? preview.results : []
  const [archiving, setArchiving] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [scheduleDirty, setScheduleDirty] = useState(false)
  const { busy, error, run } = useAction()
  const current = editing.current
  const imported = editing.imported || current?.imported
  const previous = current && { id: current.id, revision: current.revision }
  const supported = d.schemaVersion === 1 && !unsupportedRequirements(d).length
  const changed = !current || JSON.stringify(d) !== JSON.stringify(editing.definition)
  const unsaved = changed || scheduleDirty
  function update(next: PortableDefinition) {
    set(next)
    setPreview(null)
    setDiscard(false)
  }
  const updateExample = (i: number, input: string) =>
    d.schemaVersion === 1 && update({ ...d, examples: d.examples.map((e, j) => (i === j ? { ...e, input } : e)) })
  const ready = d.name.trim() && d.instructions.trim() && (d.schemaVersion === 2 || d.examples.every((e) => e.input.trim()))
  return (
    <fieldset className={styles.editor} disabled={busy}>
      {panel === 'edit' ? (
        <>
          <div className={styles.draft}>
            <span className={styles.draftTitle}>
              <FileText size={15} aria-hidden />
              <span>
                {current ? 'Revision ' + current.revision + ' · ' : ''}{imported ? 'Imported reference' : 'Local draft'}
                {d.schemaVersion === 1 && ' · Requests a private report and no external writes'}
              </span>
            </span>
            <label>
              Name
              <Input value={d.name} maxLength={100} onChange={(e) => update({ ...d, name: e.target.value })} />
            </label>
            {d.schemaVersion === 1 && (
              <div>
                When <strong>{d.on[0].event === REVIEWER.on[0].event ? 'a GitHub pull request opens' : d.on[0].event}</strong> ·{' '}
                {d.continuity === 'independent' ? 'Independent runs' : 'Requires persistent memory'}
              </div>
            )}
            <label>
              Instructions
              <Textarea
                className={styles.instructions}
                rows={d.schemaVersion === 2 ? 12 : 4}
                value={d.instructions}
                maxLength={12000}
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
            <div className={styles.toolbar}>
              <Button
                hierarchy="primary"
                size="sm"
                disabled={!ready || (!!current && !changed)}
                onClick={() =>
                  void run(async () => {
                    await api.save(d, previous, imported)
                    close()
                  })
                }
              >
                Save draft
              </Button>
              <Button hierarchy="ghost" onClick={() => (unsaved && !discard ? setDiscard(true) : close())}>
                {discard ? 'Discard changes' : unsaved ? 'Cancel' : 'Close'}
              </Button>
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
              <Button hierarchy="ghost" disabled={!ready} onClick={() => show('export')}>
                Export
              </Button>
              {current && previous && (
                <>
                  <Button
                    hierarchy="ghost"
                    onClick={() =>
                      void run(async () => {
                        setHistory(await api.history(current.id))
                        show('history')
                      })
                    }
                  >
                    History
                  </Button>
                  <Button
                    hierarchy="ghost"
                    disabled={!ready}
                    onClick={() =>
                      void run(async () => {
                        await api.save({ ...d, name: d.name.slice(0, 93) + ' (copy)' }, undefined, imported)
                        close()
                      })
                    }
                  >
                    Duplicate
                  </Button>
                  <Dialog.Root open={archiving} onOpenChange={setArchiving}>
                    <Dialog.Trigger asChild>
                      <Button hierarchy="ghost" startIcon={<Archive />}>Archive</Button>
                    </Dialog.Trigger>
                    {archiving && (
                      <ArchiveConfirm name={current.definition.name} changed={changed} archive={() => api.archive(previous)} />
                    )}
                  </Dialog.Root>
                </>
              )}
            </div>
          </div>
          {current && current.definition.schemaVersion === 2 && !imported && api.managed && (
            <ManagedRunControls api={api.managed} id={current.id} revision={current.revision} changed={changed} onChange={onChange} openRun={openRun} refreshRef={refreshRun} onDirty={setScheduleDirty} />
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
          {panel === 'history' &&
            history.map((h) => (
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
      {busy && <span role="status">Working…</span>}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </fieldset>
  )
}

function ArchiveConfirm({ name, changed, archive }: { name: string; changed: boolean; archive(): Promise<void> }) {
  const { busy, error, run } = useAction()
  return (
    <DialogPortal>
      <Dialog.Overlay className={dialog.overlay} />
      <Dialog.Content
        className={`${dialog.content} ${dialog.confirm}`}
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
