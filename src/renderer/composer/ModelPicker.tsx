import { Dropdown, DropdownMenu, DropdownMenuList, HoverTooltip, MenuOption, useDropdown } from '@orbit/design-system'
import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { agentLabel, fastUnavailable, findModel, modelLabel as label, PICKER_MORE, PICKER_ORDER, supportsFast } from '../../shared/models'
import type { AgentChoice } from '../../shared/types'
import { useAgents } from '../state/useAgents'
import { useClaudeVersion } from './claudeVersion'
import { choiceForModel } from './send'
import styles from './Composer.module.css'

const MORE = '__more__'
const FAST = '__fast__'

/**
 * Picks the agent: a model, in PICKER_ORDER, with the rest of the catalog under More (the model decides the provider
 * and effort, see choiceForModel). Under the models, a model that offers fast mode gets a Fast row that turns it on or
 * off and leaves the menu open, greyed with why when this Mac's Claude Code is too old for it (read each time the menu
 * opens, so an update shows without a restart). A model whose agent is not installed shows dimmed, says so, and cannot
 * be picked. speedOnly (a session already running, whose model is fixed): only the Fast row, which applies from the next
 * message.
 */
export function ModelPicker({
  choice,
  onChange,
  disabled,
  note,
  speedOnly = false,
}: {
  choice: AgentChoice
  onChange(next: AgentChoice): void
  disabled?: boolean
  /** Said after the model's name, such as "(session model unknown)". */
  note?: string
  speedOnly?: boolean
}) {
  const { model: value, fast } = choice
  const shown = note ? `${agentLabel(value, fast)} ${note}` : agentLabel(value, fast)
  const { open, setOpen, close, rootRef, triggerRef, onMenuKeyDown } = useDropdown()
  const rest = PICKER_MORE
  const [moreOpen, setMoreOpen] = useState(rest.includes(value))
  const fastRows = supportsFast(value) ? [FAST] : []
  const rows = speedOnly ? fastRows : [...PICKER_ORDER, MORE, ...(moreOpen ? rest : []), ...fastRows]
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  // Only a provider detection found missing; one not yet detected, or whose lookup failed, is offered as before.
  const { detected } = useAgents()
  const notInstalled = (row: string) => {
    const provider = findModel(row)?.provider
    return provider !== undefined && detected?.[provider] === 'missing'
  }

  // The window's Claude Code version, read again as the menu opens (main reads `claude --version` only when the
  // install changes or the last read is old).
  const { version: claudeVersion, refresh: refreshClaudeVersion } = useClaudeVersion()
  useEffect(() => {
    if (open) refreshClaudeVersion()
  }, [open, refreshClaudeVersion])
  const fastBlocked = fastUnavailable(value, claudeVersion)
  // The one renderer rule for fast on a model this install cannot run it on (carried over by a pick, or picked before
  // the version read landed): it drops. Main gates it too, for starts that never pass a picker.
  useEffect(() => {
    // Not for a running session (speedOnly): viewing it must not change it; main gates its next launch instead.
    if (fast && fastBlocked && !disabled && !speedOnly) onChange({ ...choice, fast: false })
  }, [fast, fastBlocked, disabled, speedOnly, choice, onChange])

  useEffect(() => {
    if (!open) return
    setActive(Math.max(0, rows.indexOf(value)))
    listRef.current?.focus()
    // Only on opening; rows change while open when More expands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const pick = (row: string) => {
    if (notInstalled(row)) return
    if (row === MORE) {
      setMoreOpen((o) => !o)
      return
    }
    if (row === FAST) {
      if (!fastBlocked) onChange({ ...choice, fast: !fast })
      return
    }
    onChange(choiceForModel(row, fast))
    close()
  }

  const onKeyDown = (e: KeyboardEvent) => {
    onMenuKeyDown(e) // Escape closes, and goes no further
    if (e.key === 'Tab') {
      e.preventDefault()
      close()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((a) => Math.min(rows.length - 1, a + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((a) => Math.max(0, a - 1))
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      pick(rows[active]!)
    } else if (e.key === 'ArrowRight' && rows[active] === MORE) {
      setMoreOpen(true)
    } else if (e.key === 'ArrowLeft' && rows[active] === MORE) {
      setMoreOpen(false)
    }
  }

  return (
    <div ref={rootRef} className={styles.pickerRoot}>
      <Dropdown
        ref={triggerRef}
        hierarchy="ghost"
        size="sm"
        label={shown}
        aria-label={`Model: ${shown}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      />
      {open && (
        <DropdownMenu className={styles.pickerMenu}>
          <DropdownMenuList
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label="Model"
            tabIndex={-1}
            aria-activedescendant={`${listId}-${active}`}
            onKeyDown={onKeyDown}
          >
            {rows.map((row, i) =>
              row === FAST ? (
                <FastRow
                  key={row}
                  blocked={fastBlocked && claudeVersion ? { needs: fastBlocked, has: claudeVersion } : null}
                  id={`${listId}-${i}`}
                  on={fast}
                  alone={speedOnly}
                  active={i === active}
                  onPointerEnter={() => setActive(i)}
                  onClick={() => pick(row)}
                />
              ) : row === MORE ? (
                <MenuOption
                  key={row}
                  id={`${listId}-${i}`}
                  label="More"
                  active={i === active}
                  expanded={moreOpen}
                  onExpandedChange={setMoreOpen}
                  onPointerEnter={() => setActive(i)}
                  onClick={() => pick(row)}
                />
              ) : (
                <MenuOption
                  key={row}
                  id={`${listId}-${i}`}
                  label={label(row)}
                  {...(notInstalled(row) ? { count: 'Not installed', 'aria-disabled': true, className: styles.missingOption } : {})}
                  level={PICKER_ORDER.includes(row) ? 0 : 1}
                  selected={row === value}
                  active={i === active}
                  onPointerEnter={() => setActive(i)}
                  onClick={() => pick(row)}
                />
              ),
            )}
          </DropdownMenuList>
        </DropdownMenu>
      )}
    </div>
  )
}

/**
 * The Fast row: on or off with its cost, or greyed with the Claude Code it needs. Greyed, it is wrapped like
 * MenuList's disabled rows: the tooltip is hover-only (the list owns focus) and aria-description carries it to the
 * keyboard.
 */
function FastRow({
  blocked,
  on,
  alone,
  ...row
}: {
  blocked: { needs: string; has: string } | null
  on: boolean
  /** The menu's only row (a running session's speed): no divider, and it says when the change applies. */
  alone: boolean
  id: string
  active: boolean
  onPointerEnter(): void
  onClick(): void
}) {
  const hint = blocked && `This Mac has Claude Code ${blocked.has}. Update it to use fast mode here.`
  const option = (
    <MenuOption
      {...row}
      aria-checked={on && !blocked}
      aria-disabled={blocked ? true : undefined}
      aria-description={hint || undefined}
      className={[!alone && styles.fastOption, blocked && styles.fastUnavailable].filter(Boolean).join(' ') || undefined}
      label="Fast"
      description={blocked ? `Needs Claude Code ${blocked.needs}+` : alone ? 'From the next turn' : 'Faster replies, higher cost'}
      count={blocked ? undefined : on ? 'On' : 'Off'}
    />
  )
  return hint ? (
    <HoverTooltip content={hint} focusable={false}>
      {option}
    </HoverTooltip>
  ) : (
    option
  )
}
