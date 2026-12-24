import { Button, Text } from '@orbit/design-system'
import { ApprovalHeading } from '../thread/ApprovalControls'
import { useEffect, useState } from 'react'
import { SOURCE_LABEL } from '../../shared/commands'
import { errorMessage } from '../../shared/errors'
import type { OrbitBridge, StartProposal } from '../../shared/types'
import { latestRead } from '../state/useBridgeRead'
import { visibleReads } from '../state/visibleReads'
import { useAction } from '../state/useAction'
import styles from './ManagedScheduleCard.module.css'
import own from './StartProposalCard.module.css'

/**
 * Session starts proposed by run `runId` above the composer. Start
 * or Dismiss each, or reply yes or no in that run. The agent's call waits on the answer. In a parent's thread, `side`
 * is the title of the side session (run `runId`) that proposed them.
 */
export function StartProposalCards({ runId, side, runs, onChange }: {
  runId: string
  side?: string
  runs: Pick<OrbitBridge['runs'], 'proposals' | 'answerProposal'>
  onChange: OrbitBridge['onChange']
}) {
  const [proposals, setProposals] = useState<StartProposal[]>([])
  const [readError, setReadError] = useState<string | null>(null)
  useEffect(() => {
    const reads = visibleReads()
    const { reread, dispose } = latestRead(() => runs.proposals(runId), (next) => {
      setProposals(next)
      setReadError(null)
    }, (err) => setReadError(errorMessage(err)))
    const off = onChange((event) => {
      if (event.kind === 'managed-request' && event.runId === runId) reads.request(reread)
    })
    reads.request(reread)
    return () => {
      reads.dispose()
      dispose()
      off()
    }
  }, [runs, onChange, runId])
  if (readError) return <Text variant="body-sm" tone="system-destructive" role="alert">{readError}</Text>
  return proposals.map((proposal) => <ProposalCard key={proposal.id} runId={runId} side={side} proposal={proposal} runs={runs} />)
}

function ProposalCard({ runId, side, proposal, runs }: {
  runId: string
  side?: string
  proposal: StartProposal
  runs: Pick<OrbitBridge['runs'], 'answerProposal'>
}) {
  const answer = useAction()
  const decide = (accept: boolean) => answer.run(async () => {
    if (!await runs.answerProposal(runId, proposal.id, accept)) throw new Error('This request expired or was already answered.')
  })
  const title = `Start ${SOURCE_LABEL[proposal.provider]} (${proposal.model}) ${proposal.topLevel ? 'parent' : 'side'} session`
  return (
    <section className={styles.request} aria-label={title}>
      <div className={styles.decision}>
        <ApprovalHeading title={title}>
          {side && <Text variant="body-sm" tone="secondary" as="div">Side session · {side}</Text>}
          <Text variant="body-sm" tone="secondary" as="div" className={styles.source} title={proposal.folder}>{proposal.folder}</Text>
          {proposal.task && <Text variant="body-sm" tone="secondary" as="div" className={own.task}>{proposal.task}</Text>}
        </ApprovalHeading>
        <div className={styles.actions}>
          <Button hierarchy="ghost" disabled={answer.busy} onClick={() => void decide(false)}>Dismiss</Button>
          <Button hierarchy="primary" disabled={answer.busy} onClick={() => void decide(true)}>Start</Button>
        </div>
      </div>
      {answer.error && <Text variant="body-sm" tone="system-destructive" role="alert">{answer.error}</Text>}
    </section>
  )
}
