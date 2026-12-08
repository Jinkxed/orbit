import { Dropdown, DropdownMenu, DropdownMenuList, HoverTooltip, MenuOption, useDropdown } from '@orbit/design-system'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { foundMissing, isHiddenProvider } from '../../shared/agents'
import { dotDisplayName, dotUnavailable, type DotStatus } from '../../shared/dot'
import { agentLabel, choiceForModel, DOT_MODEL, effortLabel, effortsFor, fastUnavailable, findModel, modelLabel as label, pickerRows, supportsFast } from '../../shared/models'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import type { AgentChoice, Provider } from '../../shared/types'
import { HOST_COLOR, HostMark } from '../board/brands'
import { useAgents } from '../state/useAgents'
import { useDot } from '../state/useDot'
import { useModels } from '../state/useModels'
import { useClaudeVersion } from './claudeVersion'
import styles from './Composer.module.css'

/**
 * The ChatGPT dot's row in a new session's picker: its name while found, "Unavailable" while it failed (named when its
 * name is known), absent otherwise (off, no dot, still looking, or not yet read).
 */
export function dotRow(status: DotStatus | null): { label: string; unavailable: boolean } | null {
  if (status?.state === 'ready' || status?.state === 'error') return { label: dotDisplayName(status), unavailable: status.state === 'error' }
  return null
}

/**
 * Whether a provider's models show in the picker (`listed`), and for one that shows but cannot be picked, what its row
 * says (`count`) and why (`why`, read by assistive tech).
 */
interface Availability {
  listed: boolean
  unavailable?: { count: string; why?: string | undefined }
}

/** A model row's props while its provider is unavailable: dimmed, saying so and why, and not pickable. */
const unavailableProps = (u: Availability['unavailable']) =>
  u ? { count: u.count, 'aria-disabled': true, ...(u.why ? { 'aria-description': u.why } : {}), className: styles.missingOption } : {}

const MORE = '__more__'
const EFFORT = '__effort__'
const FAST = '__fast__'
/** An effort level's row: its effort after this prefix, so it never collides with a model id. */
const LEVEL = `${EFFORT}:`

/**
 * Picks the agent: a model, in picker order (pickerRows), with the other shown models under More (the model decides the provider
 * and its default effort, see choiceForModel). Under the models, an Effort row opens to the model's levels (effortsFor);
 * picking one leaves the menu open. Under it, a model that offers fast mode gets a Fast row that turns it on or off and
 * leaves the menu open, greyed with why when this Mac's Claude Code is too old for it (read each time the menu opens, so
 * an update shows without a restart). Each provider's availability decides its rows: a model whose agent is not
 * installed shows dimmed, says so, and cannot be picked; a hidden provider's models are not listed at all. The board's
 * new-session picker (`offerOneConversation`) ends the top group with the ChatGPT dot under its own name (dotRow),
 * dimmed as Unavailable while it has failed, or while it is the pick and cannot start (dotUnavailable): a dot pick is
 * never swapped for another agent. A session already running (its provider fixed) shows RunSettings instead.
 */
export function ModelPicker({
  choice,
  onChange,
  disabled,
  note,
  openRequest,
  offerOneConversation = false,
}: {
  choice: AgentChoice
  onChange(next: AgentChoice): void
  disabled?: boolean
  /** Said after the model's name, such as "(session model unknown)". */
  note?: string
  /** A new value opens the menu (the composer's `/model`); the value it mounts with does not. */
  openRequest?: number
  /**
   * Offers the providers that keep one conversation of their own (PROVIDER_TRAITS.oneConversation): only a new
   * top-level session's picker, since a child session or a goal's step never runs on one. The ChatGPT dot's row shows
   * while it is found or failed (dotRow).
   */
  offerOneConversation?: boolean
}) {
  const { model: value, effort, fast } = choice
  const dot = useDot().status
  // The dot's row: while found or failed (dotRow), and whatever its state while it is the pick, so a pick never vanishes
  // from under the trigger; then it says why it cannot start (dotUnavailable).
  const dotShown = dotRow(dot) ?? (offerOneConversation && value === DOT_MODEL ? { label: dotDisplayName(dot), unavailable: true } : null)
  const named = value === DOT_MODEL ? dotDisplayName(dot) : agentLabel(value, fast, effort)
  const shown = note ? `${named} ${note}` : named
  const { open, setOpen, close, rootRef, triggerRef, onMenuKeyDown } = useDropdown()
  const { detected, hidden } = useAgents()
  // A hidden provider (in effect) is left out, and so is one keeping one conversation where it is not offered, or the
  // dot while it has no row. Only a provider detection found missing is marked; one not yet detected, or whose lookup
  // failed, is offered as before.
  const availability = (provider: Provider): Availability => {
    if (isHiddenProvider(hidden, provider)) return { listed: false }
    if (PROVIDER_TRAITS[provider].oneConversation && !offerOneConversation) return { listed: false }
    if (provider === 'dot') {
      if (!dotShown) return { listed: false }
      return dotShown.unavailable ? { listed: true, unavailable: { count: 'Unavailable', why: dotUnavailable(dot) ?? undefined } } : { listed: true }
    }
    return foundMissing(detected, provider) ? { listed: true, unavailable: { count: 'Not installed' } } : { listed: true }
  }
  const rowAvailability = (row: string): Availability => {
    const provider = findModel(row)?.provider
    return provider === undefined ? { listed: true } : availability(provider)
  }
  const listed = (row: string) => rowAvailability(row).listed
  // The models Chad's checklist shows, and the chosen one whether shown or not, read again when discovery changes the
  // catalog (useModels' version). The dot's model ends the top group: pickerRows lists only the agent CLIs' models.
  const { shown: checked, version } = useModels()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- version stands for the catalog pickerRows reads
  const picker = useMemo(() => pickerRows(checked, value), [checked, value, version])
  const top = [...picker.top, DOT_MODEL].filter(listed)
  const rest = picker.more.filter(listed)
  const [moreOpen, setMoreOpen] = useState(rest.includes(value))
  const [effortOpen, setEffortOpen] = useState(false)
  // The window's Claude Code version, read again as the menu opens (main reads `claude --version` only when the
  // install changes or the last read is old).
  const { version: claudeVersion, refresh: refreshClaudeVersion } = useClaudeVersion()
  useEffect(() => {
    if (open) refreshClaudeVersion()
  }, [open, refreshClaudeVersion])
  const fastBlocked = fastUnavailable(value, claudeVersion)
  const levels = effortsFor(value)
  const effortRows = levels.length > 0 ? [EFFORT, ...(effortOpen ? levels.map((l) => LEVEL + l) : [])] : []
  // Fast shows on a model that offers it, and greyed on one this Claude Code is too old for (fastUnavailable).
  const settingRows = [...effortRows, ...(supportsFast(value) || fastBlocked ? [FAST] : [])]
  const rows = [...top, MORE, ...(moreOpen ? rest : []), ...settingRows]
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  // The one renderer rule for fast on a model this install cannot run it on (carried over by a pick, or picked before
  // the version read landed): it drops. Main gates it too, for starts that never pass a picker.
  useEffect(() => {
    if (fast && fastBlocked && !disabled) onChange({ ...choice, fast: false })
  }, [fast, fastBlocked, disabled, choice, onChange])

  const asked = useRef(openRequest)
  useEffect(() => {
    if (openRequest === asked.current) return
    asked.current = openRequest
    if (!disabled) setOpen(true)
  }, [openRequest, disabled, setOpen])

  useEffect(() => {
    if (!open) return
    setActive(Math.max(0, rows.indexOf(value)))
    listRef.current?.focus()
    // Only on opening; rows change while open when More or Effort expands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const pick = (row: string) => {
    if (rowAvailability(row).unavailable) return
    if (row === MORE) {
      setMoreOpen((o) => !o)
      return
    }
    if (row === EFFORT) {
      setEffortOpen((o) => !o)
      return
    }
    if (row.startsWith(LEVEL)) {
      onChange({ ...choice, effort: row.slice(LEVEL.length) })
      return
    }
    if (row === FAST) {
      if (!fastBlocked) onChange({ ...choice, fast: !fast })
      return
    }
    onChange(choiceForModel(row, fast, choice))
    close()
  }
  /** The row that opens with ArrowRight and closes with ArrowLeft, with its setter. */
  const opener = (row: string | undefined) => (row === MORE ? setMoreOpen : row === EFFORT ? setEffortOpen : null)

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
      // A row the pointer closed (its chevron) can leave the active index past the end.
      const row = rows[active]
      if (row) pick(row)
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      opener(rows[active])?.(e.key === 'ArrowRight')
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
                  active={i === active}
                  onPointerEnter={() => setActive(i)}
                  onClick={() => pick(row)}
                />
              ) : row === EFFORT ? (
                <MenuOption
                  key={row}
                  id={`${listId}-${i}`}
                  label="Effort"
                  className={styles.settingOption}
                  count={effort ? effortLabel(effort) : 'Default'}
                  active={i === active}
                  expanded={effortOpen}
                  onExpandedChange={setEffortOpen}
                  onPointerEnter={() => setActive(i)}
                  onClick={() => pick(row)}
                />
              ) : row.startsWith(LEVEL) ? (
                <MenuOption
                  key={row}
                  id={`${listId}-${i}`}
                  label={effortLabel(row.slice(LEVEL.length))}
                  level={1}
                  selected={row.slice(LEVEL.length) === effort}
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
                  label={
                    row === DOT_MODEL && dotShown ? (
                      <span className={styles.dotLabel}>
                        <span className={styles.dotMark} style={dotShown.unavailable ? undefined : { color: HOST_COLOR.dot }}>
                          <HostMark provider="dot" size={10} />
                        </span>
                        {dotShown.label}
                      </span>
                    ) : (
                      label(row)
                    )
                  }
                  {...unavailableProps(rowAvailability(row).unavailable)}
                  level={top.includes(row) ? 0 : 1}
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
  ...row
}: {
  blocked: { needs: string; has: string } | null
  on: boolean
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
      className={blocked ? styles.fastUnavailable : undefined}
      label="Fast"
      description={blocked ? `Needs Claude Code ${blocked.needs}+` : 'Faster replies, higher cost'}
      count={blocked ? undefined : on ? 'On' : 'Off'}
    />
  )
  return hint ? (
    <HoverTooltip content={hint} focusable={false} fill>
      {option}
    </HoverTooltip>
  ) : (
    option
  )
}
