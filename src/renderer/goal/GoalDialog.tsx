import { Button, Field, HStack, Input, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useState } from 'react'
import { errorMessage } from '../../shared/errors'
import type { NewGoal } from '../../shared/types'
import { DEFAULT_COLOR, DEFAULT_ICON, GOAL_COLORS, GOAL_ICONS, colorValue } from './look'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import styles from './GoalDialog.module.css'

export interface GoalDialogProps {
  open: boolean
  /** Edit mode when set: the dialog starts from these values and its button reads Save. */
  initial?: NewGoal
  /** A new goal's starting title (the dialog stays a new goal); ignored when editing. */
  defaultTitle?: string
  onOpenChange(open: boolean): void
  onSubmit(value: NewGoal): void | Promise<void>
}

/** Title, icon and color for a goal. New goal and editing an existing one share it. */
export function GoalDialog({ open, initial, defaultTitle, onOpenChange, onSubmit }: GoalDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${styles.content}`} aria-describedby={undefined}>
          {/* Mounted only while open, so each opening starts from the goal being edited, or from a blank goal. */}
          <GoalForm initial={initial} defaultTitle={defaultTitle} onOpenChange={onOpenChange} onSubmit={onSubmit} />
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}

function GoalForm({ initial, defaultTitle, onOpenChange, onSubmit }: Omit<GoalDialogProps, 'open'>) {
  const [title, setTitle] = useState(initial?.title ?? defaultTitle ?? '')
  const [icon, setIcon] = useState(initial?.icon || DEFAULT_ICON)
  const [color, setColor] = useState(initial?.color || DEFAULT_COLOR)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const editing = initial !== undefined
  const canSubmit = title.trim().length > 0 && !saving

  const submit = async () => {
    if (!canSubmit) return
    setSaving(true)
    setError(null)
    try {
      await onSubmit({ title: title.trim(), icon, color })
      onOpenChange(false)
    } catch (err) {
      setError(errorMessage(err, 'Could not save the goal.'))
      setSaving(false)
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <VStack gap="padding-2xl">
        <Dialog.Title asChild>
          <Text variant="heading-h3" as="h2">
            {editing ? 'Edit goal' : 'New goal'}
          </Text>
        </Dialog.Title>
        <Field label="Title">
          <Input size="sm" value={title} autoFocus onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <VStack gap="gap-lg">
          <Text variant="body-title-sm" id="goal-icon-label">
            Icon
          </Text>
          <div role="radiogroup" aria-labelledby="goal-icon-label" className={styles.icons}>
            {GOAL_ICONS.map(({ key, label, Icon }) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={icon === key}
                aria-label={label}
                title={label}
                className={styles.iconOption}
                onClick={() => setIcon(key)}
              >
                <Icon size={18} color={icon === key ? colorValue(color) : undefined} aria-hidden />
              </button>
            ))}
          </div>
        </VStack>
        <VStack gap="gap-lg">
          <Text variant="body-title-sm" id="goal-color-label">
            Color
          </Text>
          <div role="radiogroup" aria-labelledby="goal-color-label" className={styles.colors}>
            {GOAL_COLORS.map((c) => (
              <button
                key={c.token}
                type="button"
                role="radio"
                aria-checked={color === c.token}
                aria-label={c.label}
                title={c.label}
                className={styles.swatch}
                style={{ background: colorValue(c.token) }}
                onClick={() => setColor(c.token)}
              />
            ))}
          </div>
        </VStack>
        {error && (
          <Text variant="body-sm" tone="system-destructive" role="alert">
            {error}
          </Text>
        )}
        <HStack gap="gap-lg" justify="end">
          <Dialog.Close asChild>
            <Button hierarchy="ghost" size="sm">
              Cancel
            </Button>
          </Dialog.Close>
          <Button hierarchy="primary" size="sm" type="submit" disabled={!canSubmit}>
            {editing ? 'Save' : 'Create goal'}
          </Button>
        </HStack>
      </VStack>
    </form>
  )
}
