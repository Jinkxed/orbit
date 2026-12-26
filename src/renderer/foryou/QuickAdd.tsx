import { Input, Text } from '@orbit/design-system'
import { Plus } from 'lucide-react'
import { useState } from 'react'
import type { RefObject } from 'react'
import type { NewTodo } from '../../shared/types'
import { useAction } from '../state/useAction'
import styles from './ForYou.module.css'

export interface QuickAddProps {
  onCreate(input: NewTodo): Promise<unknown>
  /** The text field, so typing on the page can move there. */
  inputRef: RefObject<HTMLInputElement>
}

/**
 * The line at the top of Tasks: the text and an optional due day; Enter saves it as Chad's own
 * follow-up with no model call. The page moves typing here through inputRef.
 */
export function QuickAdd({ onCreate, inputRef }: QuickAddProps) {
  const [text, setText] = useState('')
  const [dueOn, setDueOn] = useState('')
  // The fields stay enabled while a save is in flight (disabled ones fill grey and drop focus); run() refuses a second.
  const { run, error } = useAction()

  const save = () => {
    const value = text.trim()
    if (!value) return
    void run(async () => {
      await onCreate({ text: value, dueOn: dueOn || null })
      setText(current => current === text ? '' : current)
      setDueOn(current => current === dueOn ? '' : current)
    })
  }

  return (
    <div className={styles.quickAdd}>
      <div className={styles.quickLine}>
        <Input
          ref={inputRef}
          size="sm"
          icon={<Plus />}
          className={styles.quickText}
          aria-label="New todo"
          placeholder="Add a follow-up"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              save()
            }
          }}
        />
        <Input
          type="date"
          size="sm"
          className={styles.quickDate}
          aria-label="Due date"
          value={dueOn}
          onChange={(e) => setDueOn(e.target.value)}
        />
      </div>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </div>
  )
}
