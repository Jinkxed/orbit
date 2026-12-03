import { Input, Select, Text, useDropdown } from '@orbit/design-system'
import { Plus, Target } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { RefObject } from 'react'
import type { Goal, NewTodo } from '../../shared/types'
import dialogStyles from '../dialog.module.css'
import { GoalGlyph } from '../goal/look'
import { MenuList, openGoalItems } from '../MenuList'
import { useAction } from '../state/useAction'
import styles from './ForYou.module.css'

export interface QuickAddProps {
  goals: Goal[]
  /** A one-shot request from "New Todo": quick add takes focus (on mount or when it turns on) and calls onFocused. */
  focusQuickAdd: boolean
  onFocused(): void
  onCreate(input: NewTodo): Promise<unknown>
  /** The text field, so typing on the page can move there. */
  inputRef: RefObject<HTMLInputElement>
}

/**
 * The line at the top of For You: the text, an optional due day and an optional goal; Enter saves it as Chad's own
 * follow-up with no model call. The page moves typing here through inputRef.
 */
export function QuickAdd({ goals, focusQuickAdd, onFocused, onCreate, inputRef }: QuickAddProps) {
  const [text, setText] = useState('')
  const [dueOn, setDueOn] = useState('')
  const [goalId, setGoalId] = useState<string | null>(null)
  // The fields stay enabled while a save is in flight (disabled ones fill grey and drop focus); run() refuses a second.
  const { run, error } = useAction()

  useEffect(() => {
    if (!focusQuickAdd) return
    inputRef.current?.focus()
    onFocused()
  }, [focusQuickAdd, onFocused])

  const save = () => {
    const value = text.trim()
    if (!value) return
    void run(async () => {
      await onCreate({ text: value, dueOn: dueOn || null, goalId })
      setText('')
      setDueOn('')
      setGoalId(null)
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
        <GoalPicker goals={goals} goalId={goalId} onPick={setGoalId} />
      </div>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </div>
  )
}

/** Picks the goal a new follow-up belongs to, from the open goals; none by default. */
function GoalPicker({ goals, goalId, onPick }: { goals: Goal[]; goalId: string | null; onPick(id: string | null): void }) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const chosen = goals.find((g) => g.id === goalId)
  const items = [{ label: 'No goal', onSelect: () => onPick(null) }, ...openGoalItems(goals, onPick)]
  return (
    <div ref={rootRef} className={dialogStyles.menuRoot}>
      <Select
        ref={triggerRef}
        size="sm"
        className={styles.quickGoal}
        label={chosen ? chosen.title : 'No goal'}
        leadingIcon={chosen ? <GoalGlyph icon={chosen.icon} color={chosen.color} size={14} /> : <Target />}
        aria-label={`Goal: ${chosen ? chosen.title : 'none'}`}
        aria-haspopup="menu"
        aria-expanded={open}
        state={chosen ? 'filled' : 'enabled'}
        onClick={() => setOpen(!open)}
      />
      {open && <MenuList label="Goal" items={items} onClose={close} className={styles.menu} />}
    </div>
  )
}
