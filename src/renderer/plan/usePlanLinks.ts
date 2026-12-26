import { useCallback, useEffect, useState } from 'react'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import { LINKS_CHANGED } from '../links/LinkedWork'
import { rowUrl, type Meeting } from '../links/directory'
import { bindReplySession, type ReplyTarget } from './WorkflowState'

/** A run can receive its native ID after the user leaves Plan. Only inspect pending run IDs. */
export function usePlanLinks(api: OrbitBridge['links'], sourceRun: (id: string) => OutsideRow | undefined, revision: number) {
  const [meeting, setMeeting] = useState<Meeting | null>(null)
  const [attachedId, setAttachedId] = useState<string>()
  const attach = !!meeting && attachedId === meeting.id
  const setAttach = useCallback((value: boolean) => setAttachedId(value ? meeting?.id : undefined), [meeting])
  const [pending, setPending] = useState<{ id: string; meeting?: string; reply?: ReplyTarget }[]>([])
  const [error, setError] = useState<string>()
  const onMeeting = useCallback((next: Meeting | null) => {
    setMeeting(next)
    setAttachedId(id => id === next?.id ? id : undefined)
  }, [])
  const started = useCallback((id: string, reply?: ReplyTarget) => {
    if (reply || (attach && meeting)) {
      setError(undefined)
      setPending(previous => [...previous, { id, meeting: attach ? meeting?.id : undefined, reply }])
      setAttachedId(id => id === meeting?.id ? undefined : id)
    }
  }, [attach, meeting])
  useEffect(() => {
    if (!api || !pending.length) return
    const done = new Set<string>()
    for (const entry of pending) {
      const row = sourceRun(entry.id)
      if (!row) continue
      const url = rowUrl(row)
      if (!url && row.lastTurn !== 'failed' && row.lastTurn !== 'interrupted') continue
      done.add(entry.id)
      if (!url) {
        setError('The new session has no Orbit link. Link it manually when it becomes available.')
        continue
      }
      if (entry.reply && !bindReplySession(entry.reply, url)) {
        setError('The reply changed. Review its session link in Inbox.')
      }
      if (!entry.meeting) continue
      void api.address('meeting', entry.meeting).then(async from => {
        await api.change(from, url, 'link')
        window.dispatchEvent(new CustomEvent(LINKS_CHANGED, { detail: [from, url] }))
      }).catch(() => setError('The session started, but the meeting link could not be saved.'))
    }
    if (done.size) setPending(previous => previous.filter(item => !done.has(item.id)))
  }, [pending, api, sourceRun, revision])
  return { meeting, attach, setAttach, onMeeting, started, error }
}
