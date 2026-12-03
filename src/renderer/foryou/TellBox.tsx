import { Button, Input, Text } from '@orbit/design-system'
import { Sparkles } from 'lucide-react'
import { useState } from 'react'
import { useAction } from '../state/useAction'
import styles from './ForYou.module.css'

/**
 * The line at the bottom of For You that talks to the For You session: Enter sends the text, and the session's
 * one-line reply (or "Sent." when it has none) shows above the box until the next message, which clears it at once. A failed message stays in the
 * box with its error, so it can be sent again.
 */
export function TellBox({ onTell }: { onTell(text: string): Promise<{ reply: string | null }> }) {
  const [text, setText] = useState('')
  const [reply, setReply] = useState<string | null>(null)
  // The field stays enabled while a message is out (a disabled one fills grey and drops focus); run() refuses a second.
  const { run, busy, error } = useAction()

  const send = () => {
    const value = text.trim()
    if (!value) return
    void run(async () => {
      setReply(null)
      const answer = await onTell(value)
      setReply(answer.reply ?? 'Sent.')
      setText('')
    })
  }

  return (
    <div className={styles.tell}>
      {error ? (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      ) : busy ? (
        <Text variant="body-sm" tone="tertiary">
          For You is reading it
        </Text>
      ) : (
        reply && (
          <Text variant="body-sm" tone="secondary" role="status">
            {reply}
          </Text>
        )
      )}
      <Input
        size="sm"
        icon={<Sparkles />}
        aria-label="Tell For You"
        placeholder="Tell For You..."
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            send()
          }
        }}
      />
    </div>
  )
}

/** The one line a paused For You session shows: why it stopped, and Retry, which resumes batching. */
export function PausedLine({ reason, onResume }: { reason: string; onResume(): Promise<unknown> }) {
  const { run, error } = useAction()
  return (
    <div className={styles.paused}>
      <Text variant="body-sm" tone="secondary">
        For You is paused: {reason.replace(/\.+$/, '')}.
      </Text>
      <Button hierarchy="ghost" size="xs" onClick={() => void run(onResume)}>
        Retry
      </Button>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </div>
  )
}
