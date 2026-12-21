import { Text } from '@orbit/design-system'
import { effortLabel, modelLabel } from '../../shared/models'
import { hasManagedSchedule, type ManagedConfig, type ManagedDraft, type ManagedTiming } from '../../shared/managedRuns'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { MANAGED_DEFAULT_EFFORT, cronLabel, managedDaysLabel } from '../agents/ManagedScheduleFields'
import { folderName } from '../board/folders'
import styles from './ManagedScheduleCard.module.css'

export function scheduleLabel(config: ManagedTiming) {
  if (config.cron) return cronLabel(config.cron)
  const { time } = config
  if (!time) return 'Manual runs only'
  const clock = new Date(`2000-01-01T${time}:00Z`).toLocaleTimeString(undefined, {
    hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
  })
  return `${managedDaysLabel(config)} at ${clock}`
}

export function scheduleZone(config: ManagedTiming, timeZone: string) {
  if (!hasManagedSchedule(config)) return null
  return new Intl.DateTimeFormat(undefined, { timeZone, timeZoneName: 'longGeneric' })
    .formatToParts().find(({ type }) => type === 'timeZoneName')?.value ?? timeZone
}

export function ManagedInstructions({ draft }: { draft: ManagedDraft }) {
  return (
    <section className={styles.instructions}>
      <Text variant="body-emphasis-sm" as="h3">Instructions · Revision {draft.revision}</Text>
      <Text variant="body-sm" tone="secondary" className={styles.instructionText}>{draft.definition.instructions}</Text>
    </section>
  )
}

export function ManagedScheduleReview({ draft, config, timeZone, showAgent = true }: {
  draft: ManagedDraft
  config: ManagedConfig
  timeZone: string
  showAgent?: boolean
}) {
  const model = modelLabel(config.model, config.provider)
  const localZone = scheduleZone(config, timeZone)
  return (
    <>
      <dl className={styles.facts}>
        {showAgent && <><dt>Agent</dt><dd>{draft.definition.name}</dd></>}
        <dt>Schedule</dt><dd>{scheduleLabel(config)}
          {hasManagedSchedule(config) && <span className={styles.exact}>{localZone && localZone !== timeZone ? `${localZone} (${timeZone})` : timeZone}</span>}
        </dd>
        {config.slackCheck && <>
          <dt>Slack check</dt><dd>{config.slackCheck.channelId}
            <span className={styles.exact}>Codex reads this channel. Housekeeping screens new excerpts. Files and large batches go straight to the agent.</span>
          </dd>
          <dt>Run when</dt><dd>{config.slackCheck.match}</dd>
        </>}
        <dt>Model</dt><dd>{PROVIDER_NAME[config.provider]} · {model}
          {model !== config.model && <code className={styles.exact}>{config.model}</code>}
        </dd>
        <dt>Reasoning effort</dt><dd>{config.effort == null ? MANAGED_DEFAULT_EFFORT : effortLabel(config.effort)}</dd>
        <dt>Project folder</dt><dd>{folderName(config.folder)}<span className={styles.exact}>{config.folder}</span></dd>
        <dt>Permissions</dt><dd>Auto</dd>
      </dl>
      <ManagedInstructions draft={draft} />
    </>
  )
}
