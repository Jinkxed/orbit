import { Button, Text, useHoverTooltip } from '@orbit/design-system'
import { Check, ClipboardCopy, Copy, Link2, type LucideIcon } from 'lucide-react'
import type { SessionThread } from '../../shared/thread'
import { replyLinks } from '../links/related'
import { showLinks } from '../links/LinkActions'
import { useCopy } from '../state/useCopy'
import styles from './ThreadView.module.css'

/** Copy the provider-qualified ID read_session accepts, never a local run or outside row ID. */
export function SessionCopyActions({ data }: { data: SessionThread }) {
  const { sessionLink } = data
  const relay = data.claudeTerminal === 'relay'
  if (!sessionLink && !data.resumeCommand) return null
  return (
    <div className={styles.copyActions}>
      {sessionLink && (
        <>
          <CopyAction label="Copy session ID" hint="Copy session ID as an Orbit link" icon={Copy}
            value={sessionLink} />
          <Button hierarchy="ghost" size="xs" iconOnly aria-label="Linked work" title="Linked work" startIcon={<Link2 />}
            onClick={() => {
              const last = !data.working && data.answerComplete !== false
                ? data.thread?.items.findLast(item => item.kind === 'assistant' || item.kind === 'user') : undefined
              showLinks({ url: sessionLink }, data.title, last?.kind === 'assistant' ? replyLinks(last.text) : undefined)
            }} />
        </>
      )}
      {data.resumeCommand && (
        <CopyAction label="Connect in Terminal" icon={ClipboardCopy} value={data.resumeCommand}
          hint={relay ? 'Copy the command, then exit Claude and run it to share the prompt' : 'Copy the command to paste into your terminal'}
          success={relay ? 'Copied. Exit Claude and run the command to share the prompt.' : 'Copied'} />
      )}
    </div>
  )
}

function CopyAction({ label, icon: Icon, value, hint, success = 'Copied' }: {
  label: string; icon: LucideIcon; value: string; hint: string; success?: string
}) {
  const { copied, copy } = useCopy(value, 2500)
  const { trigger, tooltip } = useHoverTooltip<HTMLButtonElement>(hint, { describes: false })
  return (
    <>
      <Button {...trigger} hierarchy="ghost" size="xs" iconOnly aria-label={label} aria-description={hint} onClick={copy}
        startIcon={copied === 'yes' ? <Check /> : <Icon />} />
      {tooltip}
      {copied && (
        <Text as="span" variant="body-xs" tone={copied === 'yes' ? 'secondary' : 'system-destructive'}
          role={copied === 'yes' ? 'status' : 'alert'}>
          {copied === 'yes' ? success : 'Could not copy'}
        </Text>
      )}
    </>
  )
}
