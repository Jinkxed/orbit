import { useEffect, useState } from 'react'
import { todayLocal } from '../../shared/dates'

/** How often the day is checked anyway, in case the midnight timer stalled through a sleep. */
const BACKSTOP_MS = 5 * 60_000

/** Milliseconds from `now` to the next local midnight. */
const untilMidnight = (now: Date) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime()

/**
 * Today's local date (YYYY-MM-DD), turned at local midnight so what depends on the day (due today, done this week)
 * moves without waiting for a change broadcast. One timer to the next midnight reschedules itself (an early wake just
 * waits the rest). A timer can stall while the machine sleeps, and a window that stayed visible gets no visibility
 * event, so the window becoming visible or focused checks again, and a 5-minute interval is the backstop. It only
 * re-renders when the day actually turns.
 */
export function useToday(): string {
  const [today, setToday] = useState(() => todayLocal())
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      setToday(todayLocal())
      clearTimeout(timer)
      timer = setTimeout(check, untilMidnight(new Date()))
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') check()
    }
    timer = setTimeout(check, untilMidnight(new Date()))
    const backstop = setInterval(check, BACKSTOP_MS)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', check)
    return () => {
      clearTimeout(timer)
      clearInterval(backstop)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', check)
    }
  }, [])
  return today
}
