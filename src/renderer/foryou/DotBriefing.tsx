import { Button, HStack, Search, Text } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useLayoutEffect, useRef, useState } from 'react'
import { dotDisplayName } from '../../shared/dot'
import { BRIEF_LIMIT, type BriefChoice, type DotBriefingApi } from '../../shared/dotBriefing'
import { errorMessage } from '../../shared/errors'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { useDot } from '../state/useDot'
import styles from './DotBriefing.module.css'

interface BriefingProps {
  api: DotBriefingApi
  onOpenRun(runId: string): void
}

export function DotBriefing({ api, onOpenRun }: BriefingProps) {
  const { status } = useDot()
  if (!status || status.state === 'off') return null
  if (status.state === 'ready') {
    return <ConnectedBriefing key={status.roomId} api={api} onOpenRun={onOpenRun} roomId={status.roomId} name={dotDisplayName(status)} />
  }

  const guidance = status.state === 'looking'
    ? 'Orbit is looking for your ChatGPT dot.'
    : status.state === 'none'
      ? 'Your ChatGPT account has no dot. See Settings > Experimental.'
      : 'Could not connect to your ChatGPT dot. Try again in Settings > Experimental.'
  return <Text variant="body-sm" tone="secondary" role="status">{guidance}</Text>
}

type Preview = Awaited<ReturnType<DotBriefingApi['preview']>>
type Step = 'loading' | 'select' | 'previewing' | 'review' | 'sending'

function ConnectedBriefing({ api, onOpenRun, roomId, name }: BriefingProps & { roomId: string; name: string }) {
  const [open, setOpen] = useState(false)
  const [step, setStep] = useState<Step>('loading')
  const [choices, setChoices] = useState<BriefChoice[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pending = useRef<AbortController | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const excerpt = useRef<HTMLPreElement>(null)
  const openingRun = useRef(false)
  const reviewing = preview !== null

  // A room change or lost connection unmounts this instance. Ignore every outstanding response from it.
  useLayoutEffect(() => () => pending.current?.abort(), [])
  useLayoutEffect(() => {
    if (open) (reviewing ? excerpt.current : search.current)?.focus()
  }, [open, reviewing])

  async function request<T>(work: () => Promise<T>, success: (value: T) => void, failure: (err: unknown) => void) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    try {
      const result = await work()
      if (!controller.signal.aborted) success(result)
    } catch (err) {
      if (!controller.signal.aborted) failure(err)
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }

  function loadChoices() {
    setStep('loading')
    setChoices([])
    setSelected([])
    setQuery('')
    setError(null)
    void request(() => api.choices(), (items) => {
      setChoices(items)
      setStep('select')
    }, (err) => {
      setError(errorMessage(err, 'Could not load briefing choices.'))
      setStep('select')
    })
  }

  function close() {
    pending.current?.abort()
    pending.current = null
    setOpen(false)
    setUnconfirmed(null)
    setChoices([])
    setSelected([])
    setQuery('')
    setPreview(null)
    setError(null)
  }

  function toggle(key: string) {
    if (step !== 'select') return
    setSelected((keys) => {
      if (keys.includes(key)) return keys.filter((item) => item !== key)
      return keys.length < BRIEF_LIMIT ? [...keys, key] : keys
    })
  }

  function reselect(err: unknown) {
    setPreview(null)
    setSelected([])
    setQuery('')
    setError(`${errorMessage(err, 'The briefing could not be completed.')} Select items and preview again.`)
    setStep('select')
  }

  function showPreview() {
    if (step !== 'select' || !selected.length || pending.current) return
    setStep('previewing')
    setError(null)
    void request(() => api.preview(selected, roomId), (result) => {
      setPreview(result)
      setStep('review')
    }, reselect)
  }

  function openThread(runId: string) {
    openingRun.current = true
    close()
    onOpenRun(runId)
  }

  function send() {
    if (step !== 'review' || !preview || pending.current) return
    setStep('sending')
    void request(() => api.send(preview.token), ({ runId, unconfirmed }) => {
      if (!unconfirmed) return openThread(runId)
      setUnconfirmed(runId)
      setStep('review')
    }, reselect)
  }

  const filter = query.trim().toLowerCase()
  // The API supplies the order, including session recency.
  const visible = open ? choices.filter((choice) =>
    !filter || `${choice.title} ${choice.detail} ${choice.kind}`.toLowerCase().includes(filter),
  ) : []
  const title = `Brief me with ${name}`

  return (
    <Dialog.Root open={open} onOpenChange={(showing) => {
      if (showing) {
        openingRun.current = false
        setOpen(true)
        loadChoices()
      } else if (step !== 'sending') {
        close()
      }
    }}>
      <Dialog.Trigger asChild>
        <Button hierarchy="secondary" size="sm">{title}</Button>
      </Dialog.Trigger>
      {open && (
        <DialogPortal>
          <Dialog.Overlay className={dialog.overlay} />
          <Dialog.Content
            className={`${dialog.content} ${styles.content}`}
            aria-modal="true"
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              search.current?.focus()
            }}
            onCloseAutoFocus={(event) => { if (openingRun.current) event.preventDefault() }}
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => { if (event.isComposing || step === 'sending') event.preventDefault() }}
          >
            <Dialog.Title asChild>
              <Text as="h2" variant="heading-h3" className={styles.title}>{title}</Text>
            </Dialog.Title>
            <Dialog.Description asChild>
              <Text variant="body-sm" tone="secondary">
                {reviewing
                  ? 'Sending shares the selected excerpts below with your ChatGPT dot.'
                  : `Select up to ${BRIEF_LIMIT} recent sessions and open commitments to preview.`}
              </Text>
            </Dialog.Description>
            {unconfirmed && (
              <Text variant="body-sm" tone="system-destructive" role="alert">
                Orbit couldn’t confirm delivery. Check your dot in ChatGPT before sending another briefing. Open the thread to inspect this attempt.
              </Text>
            )}
            {preview ? (
              <pre ref={excerpt} className={styles.preview} tabIndex={0} role="region" aria-label="Briefing preview">{preview.text}</pre>
            ) : (
              <>
                <Search ref={search} aria-label="Search briefing choices" placeholder="Search sessions and tasks"
                  value={query} onChange={(event) => setQuery(event.target.value)} />
                <Text variant="body-sm" tone="secondary" role="status">
                  {step === 'loading' ? 'Loading briefing choices…' : `${selected.length} of ${BRIEF_LIMIT} selected`}
                </Text>
                {visible.length > 0 && (
                  <ul className={styles.choices} aria-label="Briefing choices">
                    {visible.map((choice) => {
                      const checked = selected.includes(choice.key)
                      return (
                        <li key={choice.key} className={styles.row}>
                          <label className={styles.choice}>
                            <input type="checkbox" checked={checked}
                              disabled={step === 'previewing' || (!checked && selected.length >= BRIEF_LIMIT)}
                              onChange={() => toggle(choice.key)} />
                            <span className={styles.choiceText}>
                              <Text as="span" variant="body-emphasis-sm">{choice.title}</Text>
                              <Text as="span" variant="body-sm" tone="secondary">
                                {choice.kind === 'session' ? 'Session' : 'Task'}{choice.detail && ` · ${choice.detail}`}
                              </Text>
                            </span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                )}
                {step === 'select' && visible.length === 0 && !error && (
                  <Text variant="body-sm" tone="secondary">
                    {choices.length ? 'No matching sessions or tasks.' : 'No recent sessions or open commitments are available.'}
                  </Text>
                )}
                {error && (
                  <HStack gap="gap-lg" align="center" wrap>
                    <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>
                    <Button hierarchy="ghost" size="xs" onClick={loadChoices}>Reload choices</Button>
                  </HStack>
                )}
              </>
            )}
            <HStack gap="gap-lg" justify="end" wrap className={styles.actions}>
              {reviewing && !unconfirmed && (
                <Button hierarchy="ghost" size="sm" disabled={step === 'sending'} onClick={() => {
                  setPreview(null)
                  setStep('select')
                }}>Back</Button>
              )}
              <Dialog.Close asChild>
                <Button hierarchy="secondary" size="sm" disabled={step === 'sending'}>{unconfirmed ? 'Close' : 'Cancel'}</Button>
              </Dialog.Close>
              {unconfirmed ? (
                <Button hierarchy="primary" size="sm" onClick={() => openThread(unconfirmed)}>Open thread</Button>
              ) : reviewing ? (
                <Button hierarchy="primary" size="sm" disabled={step === 'sending'} onClick={send}>
                  {step === 'sending' ? 'Sending…' : `Send to ${name}`}
                </Button>
              ) : (
                <Button hierarchy="primary" size="sm" disabled={step !== 'select' || !selected.length} onClick={showPreview}>
                  {step === 'previewing' ? 'Preparing preview…' : 'Preview'}
                </Button>
              )}
            </HStack>
          </Dialog.Content>
        </DialogPortal>
      )}
    </Dialog.Root>
  )
}
