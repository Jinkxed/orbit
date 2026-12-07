/**
 * Claude artifact calls and results as a Claude transcript records them, in the shapes Claude Code wrote by 2026-12-07,
 * with made-up ids, titles and times.
 */

export const NOW = Date.parse('2026-12-07T12:00:00.000Z')
export const T1 = '2026-12-07T11:00:00.000Z'
export const T2 = '2026-12-07T11:00:02.000Z'
export const SESSION = '11111111-2222-3333-4444-555555555555'
export const PAGE = 'https://claude.ai/artifact/PagePagePage1111111111'
export const PAGE_2 = 'https://claude.ai/artifact/PagePagePage2222222222'

/** An artifact tool call line. */
export const artifactUse = (useId: string, name: string, input: unknown, at: string, sessionId = SESSION) =>
  JSON.stringify({ type: 'assistant', sessionId, timestamp: at, message: { content: [{ type: 'tool_use', id: useId, name, input }] } })

/** Its result line, the text as Claude Code wrote it. */
export const artifactResult = (useId: string, text: string, at: string, sessionId = SESSION, isError = false) =>
  JSON.stringify({
    type: 'user',
    sessionId,
    timestamp: at,
    message: { content: [{ type: 'tool_result', tool_use_id: useId, content: [{ type: 'text', text }], ...(isError ? { is_error: true } : {}) }] },
  })
