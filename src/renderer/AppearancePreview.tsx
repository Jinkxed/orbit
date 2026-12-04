import { Button, HStack, Text } from '@orbit/design-system'
import { ArrowUp, Mic, Paperclip } from 'lucide-react'
import { useMemo } from 'react'
import { FolderPicker } from './composer/FolderPicker'
import { ModelPicker } from './composer/ModelPicker'
import { PermissionPicker } from './composer/PermissionPicker'
import { newSessionChoice } from './composer/send'
import composer from './composer/SessionComposer.module.css'
import { inertWhen } from './inert'
import { useAgents } from './state/useAgents'
import { Markdown } from './thread/Markdown'
import { FileChips } from './thread/SentAttachments'
import thread from './thread/ThreadView.module.css'
import { UserText } from './thread/ThreadView'
import styles from './AppearancePreview.module.css'

const SENT = 'Can you tighten the pricing summary before Thursday?'
/** Attached to the sent turn, so the icon theme shows too. */
const SENT_FILES = ['pricing.pdf', 'q4-plan.pdf']

const ANSWER = `### Pricing summary

The **tiered plan** keeps three levels, and *annual billing* now saves 15%. The numbers are in [the pricing doc](https://example.com) and \`pricing.ts\`.

- Starter keeps its seat limit
- Team adds SSO

\`\`\`ts
export const tiers = ['starter', 'team', 'enterprise'] as const
\`\`\`

> Ready to send once finance signs off.`

const TYPED = 'Draft the Thursday update from this thread'
const noop = () => {}

/**
 * A thread slice and the prompt box, drawn with their own components and styles, so a theme pick shows at once. A
 * picture of the app: inert, and out of the accessibility tree, so its Send and Message are never the composer's.
 */
export function AppearancePreview() {
  return (
    <section aria-label="Preview" className={styles.preview}>
      <Text variant="body-sm" tone="secondary" as="h2">
        Preview
      </Text>
      <ol className={thread.items} aria-hidden="true" {...inertWhen(true)}>
        <li className={thread.user}>
          <div className={thread.userMessage}>
            <FileChips names={SENT_FILES} className={thread.endImages} />
            <UserText text={SENT} />
          </div>
        </li>
        <li>
          <Markdown text={ANSWER} />
        </li>
        <li>
          <ComposerPreview />
        </li>
      </ol>
    </section>
  )
}

/** The prompt box as SessionComposer lays it out, its own pickers at rest on the preferred agent, text in the box. */
function ComposerPreview() {
  const { preferred } = useAgents()
  const choice = useMemo(() => newSessionChoice(preferred), [preferred])
  return (
    <div className={composer.surface}>
      <textarea aria-label="Message" rows={1} readOnly className={composer.input} value={TYPED} />
      <div className={composer.row}>
        <HStack gap="gap-xs" align="center" className={composer.pickers}>
          <Button hierarchy="ghost" size="sm" iconOnly startIcon={<Paperclip />} aria-label="Attach files" />
          <ModelPicker choice={choice} onChange={noop} />
          <FolderPicker value="/Users/me/orbit" recent={[]} onChange={noop} onChoose={noop} />
          <PermissionPicker value="auto" onChange={noop} />
        </HStack>
        <HStack gap="gap-xs" align="center" className={composer.actions}>
          <Button hierarchy="ghost" size="sm" iconOnly startIcon={<Mic />} aria-label="Voice" className={composer.round} />
          <Button hierarchy="primary" size="sm" iconOnly startIcon={<ArrowUp />} aria-label="Send" className={composer.round} />
        </HStack>
      </div>
    </div>
  )
}
