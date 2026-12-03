import { Button, Stack, Tag, Text } from '@orbit/design-system'
import { COMPARE_KIND_LABEL, isComparisonAction } from '../../shared/runs'
import { formatTime } from '../../shared/status'
import { MAX_SCANNED_FILES } from '../../shared/types'
import type { ArtifactVersion, Run } from '../../shared/types'
import { FileIcon } from '../theme/icons'
import type { CompareLoad } from './comparing'
import { GoalSection } from './GoalSection'
import shared from './shared.module.css'

const CHANGED_TITLE = 'Changed since recorded. It can be reviewed once a run records it again.'

const TRUNCATED_NOTE = `Scanned the first ${MAX_SCANNED_FILES.toLocaleString('en-US')} files; some changes may be missing`

/** path relative to folder when it lies inside it; otherwise the full path. */
export function relativeTo(path: string, folder: string | undefined): string {
  if (!folder) return path
  const base = folder.endsWith('/') ? folder : `${folder}/`
  return path.startsWith(base) ? path.slice(base.length) : path
}

/**
 * The current version of each file the goal's runs changed, its path relative to the run folder that recorded it,
 * tagged when the file on disk changed since. A run whose scan hit the file cap says so, so the limit is never silent.
 */
export function Files({
  files,
  runs,
  onReview,
  compareLoad,
}: {
  files: ArtifactVersion[]
  runs: Run[]
  /** Offered on each file: a review of the version shown. A file changed since recorded waits for a new version. */
  onReview?(version: ArtifactVersion): void
  /** The review preview loading or failed, keyed `file:<versionId>`. */
  compareLoad?: CompareLoad | null
}) {
  const truncated = runs.some((r) => r.filesTruncated)
  if (files.length === 0 && !truncated) return null
  const runOf = new Map(runs.map((r) => [r.id, r]))
  return (
    <GoalSection id="files-heading" title="Files">
      {truncated && (
        <Text variant="body-sm" tone="secondary">
          {TRUNCATED_NOTE}
        </Text>
      )}
      {files.length > 0 && (
        <ul aria-label="Files" className={shared.list}>
          {files.map((f) => {
            const name = relativeTo(f.path, runOf.get(f.runId)?.folder)
            const load = compareLoad?.key === `file:${f.id}` ? compareLoad : null
            // A second opinion or review works on copies in its own folder; like the run itself, its files offer no
            // review, and say where they came from so two files of one name are told apart.
            const action = runOf.get(f.runId)?.stepAction
            const from = isComparisonAction(action) ? `From ${COMPARE_KIND_LABEL[action].toLowerCase()}` : null
            return (
              <li key={f.id} className={shared.item} data-artifact-id={f.artifactId}>
                <Stack direction="row" gap="gap-sm" align="center" wrap>
                  <FileIcon path={f.path} />
                  <Text variant="body-md" className={shared.verbatim} title={f.path}>
                    {name}
                  </Text>
                  {from && (
                    <Tag>
                      {from}
                    </Tag>
                  )}
                  {f.changedSince && (
                    <Tag color="warning">
                      Changed since
                    </Tag>
                  )}
                  <Text variant="body-xs" tone="tertiary">
                    {formatTime(new Date(f.recordedAt))}
                  </Text>
                  {onReview && !from && (
                    <Button
                      hierarchy="ghost"
                      size="xs"
                      aria-label={`Review ${name}`}
                      title={f.changedSince ? CHANGED_TITLE : undefined}
                      disabled={f.changedSince || Boolean(compareLoad?.busy)}
                      aria-busy={load?.busy ? true : undefined}
                      onClick={() => onReview(f)}
                    >
                      Review
                    </Button>
                  )}
                </Stack>
                {load?.error && (
                  <Text variant="body-sm" tone="system-destructive" role="alert">
                    {load.error}
                  </Text>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </GoalSection>
  )
}
