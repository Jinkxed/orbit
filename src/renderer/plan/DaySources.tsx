import { useMemo, useState } from 'react'
import { CalendarDays, FileText, RefreshCw } from 'lucide-react'
import {
  dayAccountKey, parseDaySnapshot, reviewDaySnapshot,
  type DayAccount, type DaySnapshot,
} from '../../shared/planDay'
import { alignDayAccount, type DayStorage } from './DayStorage'
import type { CalendarControl } from './useCalendarAgent'
import styles from './DayWorkspace.module.css'

interface ReviewProps {
  sourceText: string
  data: DayStorage
  blocked: (snapshot: DaySnapshot, account: DayAccount | undefined) => string | undefined
  onCancel: () => void
  onConfirm: (snapshot: DaySnapshot, excluded: ReadonlySet<string>) => void
}

export function DaySourceReview({ sourceText, data, blocked, onCancel, onConfirm }: ReviewProps) {
  const result = useMemo(() => {
    try {
      return { snapshot: parseDaySnapshot(sourceText) }
    } catch (error) {
      return { error: error instanceof SyntaxError ? 'Choose a response containing a single Plan snapshot JSON object.' : (error as Error).message }
    }
  }, [sourceText])
  if (!result.snapshot) return (
    <section className={styles.card} aria-label="Review day snapshot">
      <p role="alert">{result.error}</p>
      <button type="button" onClick={onCancel}>Dismiss response</button>
    </section>
  )
  const snapshot = alignDayAccount(result.snapshot, data)
  const account = data.accounts.find(item => item.key === dayAccountKey(snapshot.account))
  return (
    <SnapshotPreview key={sourceText} snapshot={snapshot} account={account} blocked={blocked(snapshot, account)}
      onCancel={onCancel} onConfirm={onConfirm} />
  )
}

function SnapshotPreview({ snapshot, account, blocked, onCancel, onConfirm }: {
  snapshot: DaySnapshot
  account?: DayAccount
  blocked?: string
  onCancel: () => void
  onConfirm: ReviewProps['onConfirm']
}) {
  // A changed source wins for that calendar only. Keep unrelated pending exclusions.
  const [baseline, setBaseline] = useState(account?.excluded)
  const [excluded, setExcluded] = useState(() => new Set(account?.excluded))
  if (baseline !== account?.excluded) {
    const next = new Set(excluded)
    for (const id of baseline ?? []) if (!account?.excluded.includes(id)) next.delete(id)
    for (const id of account?.excluded ?? []) if (!baseline?.includes(id)) next.add(id)
    setBaseline(account?.excluded)
    setExcluded(next)
  }
  const preview = useMemo(() => reviewDaySnapshot(snapshot, excluded), [snapshot, excluded])
  const format = useMemo(() => new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short', timeZone: snapshot.zone }), [snapshot.zone])
  return (
    <section className={styles.card} aria-label="Review day snapshot">
      <h3>Review day snapshot</h3>
      <p>{snapshot.account.label} · {snapshot.account.provider} · {snapshot.day} · {snapshot.zone}</p>
      <p>Check the account and calendars before saving. Saving makes this the active calendar account in Plan.</p>
      {snapshot.coverage === 'partial' && <p>Partial coverage. Some calendar time could not be checked.</p>}
      <fieldset className={styles.calendars}>
        <legend>Include calendar details</legend>
        {snapshot.calendars.length === 0 && <p>No calendars in this response.</p>}
        {snapshot.calendars.map(calendar => (
          <label key={calendar.id}>
            <input type="checkbox" disabled={calendar.visibility === 'private'}
              checked={calendar.visibility === 'included' && !excluded.has(calendar.id)}
              onChange={event => {
                const next = new Set(excluded)
                if (event.target.checked) next.delete(calendar.id)
                else next.add(calendar.id)
                setExcluded(next)
              }} />
            {calendar.title}
          </label>
        ))}
      </fieldset>
      {preview.occurrences.length > 0 && <details className={styles.reviewItems} open>
        <summary>Calendar entries ({preview.occurrences.length})</summary>
        <ul>
          {preview.occurrences.map((event, index) => (
            <li key={index}>
              <strong>{event.cancelled ? 'Cancelled occurrence' : event.title ?? 'Protected time'}</strong>
              {!event.cancelled && <> · {format.formatRange(event.start, event.end)}</>}
              {event.brief && Object.values(event.brief).filter(Boolean).map((line, lineIndex) => <div key={lineIndex}>{line}</div>)}
            </li>
          ))}
        </ul>
      </details>}
      {preview.evidence.length > 0 && <details className={styles.reviewItems} open>
        <summary>Meeting evidence ({preview.evidence.length})</summary>
        {preview.evidence.map((item, index) => (
          <div className={styles.evidence} key={index}>
            <strong>{item.source} · {item.reference}</strong>
            <p>{preview.occurrences.find(event => event.calendarId === item.calendarId && event.eventId === item.eventId &&
              event.originalStart === item.originalStart)?.title}</p>
            {item.summary && <p>{item.summary}</p>}
            {item.claims.map((claim, claimIndex) => (
              <p key={claimIndex}>{claim.action} · {claim.kind}{claim.owner ? ' · ' + claim.owner : ''}
                {claim.side === 'mine' ? ' · Your action' : claim.side === 'other' ? ' · Someone else’s action' : ' · Ownership unresolved'}
                {claim.due ? ' · ' + claim.due : ''}<br />“{claim.quote}”{claim.locator ? ' · ' + claim.locator : ''}</p>
            ))}
          </div>
        ))}
      </details>}
      {preview.unresolved > 0 && <p>{preview.unresolved} unresolved meeting matches will remain unattached.</p>}
      {blocked && <p role="alert">{blocked}</p>}
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={Boolean(blocked)} onClick={() => onConfirm(snapshot, excluded)}>
          Confirm and save snapshot
        </button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </section>
  )
}

export function DaySourceControls({ snapshot, account, accounts, onAccount, agent, mismatch, onOffline, onRevoke, onExclude }: {
  account: DayAccount | undefined
  accounts: DayAccount[]
  snapshot?: DaySnapshot
  onAccount: (key: string | null) => void
  mismatch: boolean
  agent?: CalendarControl
  onOffline: () => void
  onRevoke: () => void
  onExclude: (id: string) => void
}) {
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null)
  const status = agent?.status
  const needsAccount = accounts.length > 0 && !account
  const calendars = useMemo(() => {
    const entries = new Map<string, DaySnapshot['calendars'][number]>()
    for (const snapshot of account?.snapshots ?? []) {
      for (const calendar of snapshot.calendars) if (!entries.has(calendar.id)) entries.set(calendar.id, calendar)
    }
    return [...entries.values()]
  }, [account])
  return (
    <>
      <div className={styles.calendar}>
        <div className={styles.coverage}>
          <FileText size={15} aria-hidden />
          <div>
            {snapshot ? <>Snapshot from {new Date(snapshot.capturedAt).toLocaleString()}</> : status?.enabled ? 'No calendar snapshot for this day' : 'Sync today’s calendar now and every hour using existing read access.'}
            {status?.enabled && <p>{status.syncing ? 'Syncing calendar…' : status.hourly ? 'Calendar Agent · Every hour' : 'Calendar Agent · Custom schedule'}</p>}
            {needsAccount && <p>Select a calendar account to enable sync.</p>}
            {mismatch && !needsAccount && <p role="alert">Calendar Agent returned a different account. Check the session in Agents before switching sources.</p>}
            {(agent?.error || status?.error) && <p role="alert">{agent?.error || status?.error}</p>}
            {account?.offline && <p>Offline mode</p>}
            {snapshot?.coverage === 'partial' && <p>Partial coverage. Focus gaps are unavailable.</p>}
            {snapshot && snapshot.unresolved > 0 && <p>Unresolved meeting matches · {snapshot.unresolved}</p>}
          </div>
        </div>
        <button type="button" className={styles.primary} onClick={() => void agent?.change(account?.key)}
          disabled={!status || agent?.pending || (!status.enabled && (needsAccount || account?.offline || !!status.error))}>
          <RefreshCw size={14} aria-hidden="true" /> {status?.enabled ? 'Pause Calendar Agent' : 'Enable Calendar Agent'}
        </button>
      </div>
      {accounts.length > 0 && <details className={styles.sources}>
        <summary><CalendarDays size={15} aria-hidden="true" /> Calendar sources</summary>
        <div className={styles.sourceOptions}>
          <label className={styles.field}>Calendar account
            <select value={account?.key ?? ''} onChange={event => onAccount(event.target.value || null)}>
              <option value="">No active calendar</option>
              {accounts.map(item => <option value={item.key} key={item.key}>{item.label} · {item.snapshots[0]?.account.provider}</option>)}
            </select>
          </label>
          {account && <button type="button" disabled={agent && (!status || agent.pending)} onClick={onOffline}>{account.offline ? 'Allow snapshot imports' : 'Use offline snapshot'}</button>}
          {account && calendars.length > 0 && <fieldset className={styles.calendars}>
            <legend>Show calendar details</legend>
            {calendars.map(calendar => <label key={calendar.id}>
              <input type="checkbox" checked={calendar.visibility === 'included' && !account.excluded.includes(calendar.id)}
                disabled={calendar.visibility === 'private'} onChange={() => onExclude(calendar.id)} />
              {calendar.title}
            </label>)}
            <p>Excluded events reserve busy time. Restoring details requires a fresh snapshot.</p>
          </fieldset>}
          {account && (account.key === confirmRevoke
            ? <div className={styles.warning}>
                <p>Remove imported events and meeting evidence for {account.label}? A fresh snapshot is required to reopen their private notes.</p>
                <div className={styles.actions}>
                  <button type="button" disabled={agent && (!status || agent.pending)} onClick={() => { onRevoke(); setConfirmRevoke(null) }}>Confirm revoke</button>
                  <button type="button" onClick={() => setConfirmRevoke(null)}>Cancel revoke</button>
                </div>
              </div>
            : <button type="button" onClick={() => setConfirmRevoke(account.key)}>Revoke saved source</button>)}
        </div>
      </details>}
    </>
  )
}
