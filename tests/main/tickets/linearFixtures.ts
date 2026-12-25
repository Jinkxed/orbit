/** Codex records one completed event per tool called inside the script. */
export function linearEvent(thread: string, timestamp: string, tool: string, result: unknown, item = {}, payload = {}) {
  return JSON.stringify({
    type: 'event_msg', timestamp,
    payload: { type: 'item_completed', thread_id: thread, item: {
      type: 'McpToolCall', id: 'exec-' + crypto.randomUUID(), server: 'codex_apps', tool, appName: 'Linear',
      arguments: {}, status: 'completed', result, ...item,
    }, ...payload },
  })
}
