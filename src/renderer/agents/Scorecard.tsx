import { Button, Input, Table, Text } from '@orbit/design-system'
import { ArrowDown, ArrowUp, ArrowUpDown, Clock3, Folder, SlidersHorizontal, Check, Circle } from 'lucide-react'
import { useState } from 'react'
import { FailureDetails, type useInvestigation } from './FailureDetails'
import { ManagedRunHistory } from './ManagedRunHistory'
import { folderName } from '../../shared/folders'
import { HOST, HOST_COLOR, HostMark } from '../board/brands'
import { activity, dollars, hours, outcomes, returnOnCost, type Controls, type Summary } from './weekly'
import styles from './Agents.module.css'

const columns = { runtime: 'Agent hours', cost: 'Est. API cost', saved: 'Time saved', net: 'Net value', roi: 'ROI' }
type Column = keyof typeof columns

const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 })
const formatROI = (roi: number | null) => roi === null ? '—' : percent.format(roi)
const tone = (value: number | null) => value === null || value === 0 ? undefined : value > 0 ? styles.gain : styles.loss

export function Scorecard({ rows, select }: { rows: Summary[]; select(row: Summary): void }) {
  const [order, sort] = useState<{ by: Column; direction: number }>()
  const included = rows.filter(row => row.net !== null)
  const sum = (by: 'saved' | 'cost' | 'net') => included.length ? included.reduce((n, row) => n + row[by]!, 0) : null
  const net = sum('net')
  const cost = sum('cost')
  const roi = returnOnCost(net, cost)
  const ordered = order ? [...rows].sort((a, b) => {
    const x = a[order.by], y = b[order.by]
    if (x === null || y === null) return Number(x === null) - Number(y === null)
    return order.direction * (x - y)
  }) : rows
  return <>
    <div className={styles.returns}>
      <div className={styles.metrics}>
        <span>Estimated ROI<strong className={tone(roi)}>{formatROI(roi)}</strong></span>
        <span>Net value<strong>{dollars(net)}</strong></span>
        <span>Time saved<strong>{hours(sum('saved'))}</strong></span>
        <span>Est. API cost<strong>{dollars(cost)}</strong></span>
      </div>
      <div className={styles.calculation}>
        {included.length} of {rows.length} agents included
        {included.length > 0 && ' · ' + outcomes(included.reduce((sum, row) => sum + row.useful, 0))}
        {cost === 0 && ' · ROI needs a nonzero cost'}
        {!included.length && ' · Check useful results and set minutes saved for priced runs.'}
      </div>
    </div>
    <Table className={styles.report} paddingY="padding-md" headerPaddingY="padding-sm" aria-label="Weekly agent value">
      <Table.Head><Table.Row><Table.HeaderCell>Agent</Table.HeaderCell>
        {(Object.keys(columns) as Column[]).map(by => {
          const direction = order?.by === by ? order.direction : 0
          const Icon = direction === 0 ? ArrowUpDown : direction > 0 ? ArrowUp : ArrowDown
          return <Table.HeaderCell key={by} align="end" aria-sort={direction === 0 ? 'none' : direction > 0 ? 'ascending' : 'descending'}>
            <button onClick={() => sort({ by, direction: direction === -1 ? 1 : -1 })}>{columns[by]} <Icon size={12} aria-hidden /></button>
          </Table.HeaderCell>
        })}
      </Table.Row></Table.Head>
      <Table.Body>{ordered.map(row =>
        <Table.Row key={row.id} onClick={() => select(row)}>
          <Table.HeaderCell scope="row">
            <button className={styles.agentName}>
              {row.snapshot && <span style={{ color: HOST_COLOR[row.snapshot.provider] }} title={HOST[row.snapshot.provider]}>
                <HostMark provider={row.snapshot.provider} size={15} />
              </span>}
              {row.name}
            </button>
            {row.count > 0 && <Text variant="body-xs" tone="secondary" as="div">{row.reason ?? outcomes(row.useful)}</Text>}
          </Table.HeaderCell>
          {row.runtime === null && row.cost === null && row.saved === null ?
            <Table.Cell colSpan={5} align="end" className={styles.unpriced}>{activity(row)}</Table.Cell> : <>
              <Table.Cell align="end">{hours(row.runtime)}</Table.Cell>
              <Table.Cell align="end">{dollars(row.cost)}</Table.Cell>
              <Table.Cell align="end">{hours(row.saved)}</Table.Cell>
              <Table.Cell align="end">{dollars(row.net)}</Table.Cell>
              <Table.Cell align="end"><strong className={tone(row.roi)}>{formatROI(row.roi)}</strong></Table.Cell>
            </>}
        </Table.Row>)}</Table.Body>
    </Table>
  </>
}

export function Assumptions({ rows, controls }: { rows: Summary[]; controls: Controls }) {
  const rate = controls.values.rate
  return <>
    <label className={styles.rateBox}>
      <span>Value of your time</span><strong>{dollars(rate)}/hr</strong>
      <input className={styles.rate} type="range" min={0} max={250} step={5} value={rate} onChange={e => controls.rate(e.target.valueAsNumber)} />
    </label>
    <div>
      <Text as="h3" variant="body-emphasis-sm">Minutes saved per useful outcome</Text>
      <Text as="div" variant="body-sm" tone="secondary">Subtract time you spend reviewing.</Text>
    </div>
    <div>{rows.filter(row => row.snapshot).map(row => <label key={row.id} className={styles.assumption}>
      <span>{row.name}</span>
      <Input type="number" size="sm" min={0} max={1440} value={row.minutes || ''} placeholder="min" aria-label={row.name + ' minutes saved'}
        onChange={e => { if (e.target.validity.valid) controls.minutes(row.id, Number(e.target.value)) }} />
    </label>)}</div>
    <div className={styles.calculation}>
      <div>Net value = time saved × hourly rate − API cost</div>
      <div>ROI = net value ÷ API cost</div>
    </div>
    <Text as="div" variant="body-sm" tone="secondary">Only results marked useful count toward savings. Agent hours measure runtime. Costs use API list prices.</Text>
    <Button hierarchy="ghost" size="xs" onClick={controls.reset}>Reset assumptions</Button>
  </>
}

export function AgentSummary({ row, controls, timeZone, schedule, openRun, assumptions, investigation, failureId, showFailure }: {
  investigation: ReturnType<typeof useInvestigation>; failureId?: string; showFailure(id: string): void
  row: Summary; controls: Controls; timeZone: string; schedule: string; openRun(id: string): void; assumptions(): void
}) {
  const { snapshot, draft } = row
  const [expanded, expand] = useState(false)
  if (!draft) return null
  const selected = failureId ? snapshot?.history.find(a => a.id === failureId) : snapshot?.history[0]
  const failure = selected?.outcome === 'failed' ? selected : undefined
  const instructions = draft.definition.instructions
  const long = instructions.length > 155 || instructions.split('\n').length > 3
  return <>
    {snapshot && failure && <FailureDetails draft={draft} snapshot={snapshot} attempt={failure}
      timeZone={timeZone} investigation={investigation} />}
    <div className={styles.identity}>
      {snapshot && <div className={styles.context}>
        <span style={{ color: HOST_COLOR[snapshot.provider] }} title={HOST[snapshot.provider]}><HostMark provider={snapshot.provider} size={14} /></span>
        <Folder size={13} /><span title={snapshot.folder}>{folderName(snapshot.folder)}</span>
        <Clock3 size={13} /><span>{schedule}</span>
      </div>}
      <div className={styles.intent} data-folded={long && !expanded}>{instructions}</div>
      {long && <Button hierarchy="ghost" size="xs" aria-expanded={expanded} onClick={() => expand(!expanded)}>
        {expanded ? 'Show less' : 'Full instructions'}
      </Button>}
    </div>
    {snapshot && <>
      <section className={styles.ledger}>
        <div className={styles.ledgerHead}>
          <Text as="h3" variant="body-emphasis-sm">This week</Text>
          <span>{activity(row, 'run')}</span>
          <Button hierarchy="ghost" size="xs" iconOnly startIcon={<SlidersHorizontal />} onClick={assumptions}
            title="Adjust assumptions" aria-label="Adjust assumptions" />
        </div>
        <div className={styles.metrics}>
          <span>Agent hours<strong>{hours(row.runtime)}</strong></span>
          <span>Time saved<strong>{hours(row.saved)}</strong></span>
          <span>API cost<strong>{dollars(row.cost)}</strong></span>
          <span>Net value<strong className={row.net === null ? undefined : row.net >= 0 ? styles.gain : styles.loss}>{dollars(row.net)}</strong></span>
        </div>
        <div className={styles.calculation}>
          {row.partial ? 'Only the last ten attempts are available.' : !row.count ? 'No runs this week' :
            !row.minutes ? <button onClick={assumptions}>Set minutes saved per result</button> :
            <>{row.useful} useful × {row.minutes} min at {dollars(controls.values.rate)}/hr{row.cost === null ? ' · Cost unavailable' : ''}</>}
        </div>
      </section>
      <ManagedRunHistory state={{ history: snapshot.history, timeZone, lastAt: null, lastAttempt: null }} openRun={openRun}
        showFailure={showFailure} failureId={failure?.id}
        review={(id, date) => {
          const attempt = row.attempts.find(a => a.id === id && a.outcome === 'completed')
          if (!attempt) return null
          const useful = controls.values.useful[id] === attempt.at
          return <div className={styles.review}>
            {attempt.costUsd !== null && <span>{dollars(attempt.costUsd)}</span>}
            <button role="checkbox" aria-checked={useful} aria-label={'Useful result on ' + date}
              onClick={() => controls.confirm(id, attempt.at, !useful)}>
              {useful ? <Check size={13} /> : <Circle size={12} />} Useful
            </button>
          </div>
        }} />
    </>}
  </>
}
