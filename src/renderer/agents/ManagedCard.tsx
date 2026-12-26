import { memo } from 'react'
import { Button, DropdownSelect, HoverTooltip, Text } from '@orbit/design-system'
import { ArrowRight, Clock3, Folder, Settings2 } from 'lucide-react'
import type { SessionRef } from '../../shared/thread'
import { folderName } from '../../shared/folders'
import type { AgentDraft } from '../../shared/portableAgents'
import { plural } from '../../shared/text'
import { FoldToggle } from '../board/SessionCard'
import { TicketChip } from '../board/TicketChip'
import { OrbitManagedMark } from '../board/brands'
import { AgentItem } from './AgentGroups'
import { useCardState, type AgentCards } from './cardState'
import { ProviderMark } from './AgentRow'
import boardStyles from '../board/Board.module.css'
import side from '../board/sideSessions.module.css'
import { managedDate } from './ManagedScheduleFields'
import { OUTCOME } from './ManagedRunHistory'
import { attentionReason, type Group, type RecentSession } from './overview'
import { activity, dollars, hours, outcomes, type Controls, type Summary } from './weekly'
import { agoWords } from './words'
import { LinkActions } from '../links/LinkActions'
import styles from './Agents.module.css'

export function ManageButton({ label = 'Manage agent', onClick }: { label?: string; onClick(): void }) {
  return <HoverTooltip content="Manage agent" focusable={false}>
    <Button hierarchy="ghost" size="xs" iconOnly startIcon={<Settings2 />} aria-label={label} onClick={onClick} />
  </HoverTooltip>
}

export const ManagedCard = memo(function ManagedCard({ cards, row, controls, now, timeZone, schedule, selected, open, onGoTo, edit, group, sessions }: {
  cards: AgentCards; row: Summary; controls: Controls; now: number; timeZone: string; schedule: string; selected: boolean
  open(row: Summary): void; onGoTo(target: { ref: SessionRef }): void; edit(draft: AgentDraft): void
  group: Group; sessions: RecentSession[]
}) {
  const { ref, open: expanded, toggle } = useCardState(row.id, cards)
  const { draft, snapshot } = row
  if (!draft) return null
  const title = <Text variant="body-emphasis-sm" as="span" className={boardStyles.titleLine} title={row.name}>{row.name}</Text>
  const linkActions = <LinkActions kind="agent" objectKey={draft.id} />
  if (!snapshot) return <AgentItem row={row} itemRef={ref} bandActions={linkActions}>
    <button className={`${styles.card} ${styles.tile} ${styles.draft}`} data-state={group} onClick={() => edit(draft)}>
      <span className={boardStyles.band}><OrbitManagedMark size={16} alt="Orbit Managed" />{title}</span>
      <span className={styles.goal}>{draft.definition.instructions}</span>
      <span className={styles.summary}>{schedule} · r{draft.revision}</span>
      <span className={styles.sessionBar}>{group === 'idle' ? 'Already set up in Plan' : 'Needs you'}
        <strong>{group === 'idle' ? 'View draft' : 'Review draft'} <ArrowRight size={14} /></strong></span>
    </button>
  </AgentItem>
  const latest = snapshot.history[0]
  const waiting = sessions.find(s => s.waiting)
  const live = waiting ?? sessions.find(s => s.running)
  const target = live ?? sessions[0]
  const openSession = (s: RecentSession) => onGoTo({ ref: s.waitingOn
    ? { type: s.waitingOn.kind, id: s.waitingOn.id } : { type: 'run', id: s.runId } })
  const when = waiting?.at ?? (snapshot.needsApproval ? undefined : latest?.at)
  const result = attentionReason(row, waiting?.waiting) ?? (
    group === 'running' && latest?.outcome !== 'starting' ? 'Running'
      : !latest ? 'No runs this week'
      : latest.outcome === 'completed' ? 'Completed' : OUTCOME[latest.outcome]
  )
  const age = (at: number) => agoWords(new Date(at).toISOString(), now)
  const signal = result + (when !== undefined ? ' · ' + age(when) : '')
  return <AgentItem row={row} itemRef={ref}>
    <div className={`${styles.card} ${styles.tile}`} data-state={group} data-selected={selected}>
      <div className={boardStyles.band}>
        <OrbitManagedMark size={16} alt="Orbit Managed" />
        <button className={styles.inspect} onClick={() => open(row)}>
          {title}
        </button>
        <span className={styles.spacer} />
        <ProviderMark provider={snapshot.provider} />
        {linkActions}
        <ManageButton label={`Manage ${row.name}`} onClick={() => edit(draft)} />
      </div>
      <span className={styles.goal}>{draft.definition.instructions}</span>
      <div className={styles.summary}>
        {result === 'Failed' && latest ? <button className={`${styles.signal} ${styles.failed}`}
          title={'Show failure · ' + managedDate(latest.at, timeZone)} onClick={() => open(row)}>
          {signal} <ArrowRight size={12} />
        </button> : <span className={styles.signal} title={when !== undefined ? result + ' · ' + managedDate(when, timeZone) : undefined}>
          {signal}
        </span>}
        {snapshot.needsApproval ? <button className={styles.latest} onClick={() => edit(draft)}>
          Review revision <ArrowRight size={13} />
        </button> : row.partial ? <span>Partial history</span> : row.runs > 0 && <Headline row={row} controls={controls} />}
      </div>
      <div className={styles.footer}>
        <Folder size={13} /><span title={snapshot.folder}>{folderName(snapshot.folder)}</span>
        <Clock3 size={13} /><span title={schedule}>{schedule}</span>
      </div>
      <div className={styles.sessionBar}>
        {target ? <>
          <FoldToggle text={plural(sessions.length, 'session', 'sessions')} open={expanded} onToggle={toggle}
            aria-label={`Sessions of ${row.name}`} />
          <TicketChip tickets={target.waitingOn ? target.waitingOn.tickets : target.tickets} />
          <button className={styles.latest} data-card-action="session" onClick={() => openSession(target)} title={target.title || managedDate(target.at, timeZone)}>
            {waiting ? 'Review session' : target.running ? 'Open session' : 'Latest session'} <ArrowRight size={13} />
          </button>
        </> : <span>No linked sessions</span>}
      </div>
    </div>
    {expanded && sessions.length > 0 && <ul className={styles.runs} aria-label={`Recent sessions of ${row.name}`}>
      {sessions.map(s => <li key={s.runId} className={side.row}>
        <TicketChip tickets={s.tickets} />
        <button data-card-action={s.runId} className={side.title} onClick={() => onGoTo({ ref: { type: 'run', id: s.runId } })} title={managedDate(s.at, timeZone)}>
          <Text as="span" variant="body-sm" className={boardStyles.titleLine}>{s.title || managedDate(s.at, timeZone)}</Text>
        </button>
        <Text as="span" variant="body-xs" tone="tertiary">{s.waiting || (s.running ? 'Running' : age(s.at))}</Text>
      </li>)}
    </ul>}
  </AgentItem>
})

function Headline({ row, controls }: { row: Summary; controls: Controls }) {
  const options = [
    { value: 'activity', label: activity(row, 'run') },
    { value: 'outcomes', label: outcomes(row.useful) },
  ]
  if (row.runtime !== null) options.push({ value: 'runtime', label: hours(row.runtime) + ' active' })
  if (row.cost !== null) {
    options.push({ value: 'cost', label: dollars(row.cost) + ' API est.' })
    if (row.useful) options.push({ value: 'unit', label: dollars(row.cost / row.useful) + ' per useful outcome' })
  }
  if (row.saved !== null) options.push({ value: 'saved', label: hours(row.saved) + ' saved' })
  if (row.net !== null) options.push({ value: 'net', label: dollars(row.net) + ' est. net value' })
  const metric = controls.values.metrics?.[row.id]
  const fallback = row.cost !== null ? 'cost' : row.runtime !== null ? 'runtime' : row.useful ? 'outcomes' : 'activity'
  return <DropdownSelect data-card-action="metric" className={styles.metric} size="xs" name={'Headline metric for ' + row.name} options={options}
    value={metric && options.some(o => o.value === metric) ? metric : fallback}
    onValueChange={next => controls.metric(row.id, next)} />
}
