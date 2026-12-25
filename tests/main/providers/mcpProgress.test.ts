import { expect, it, vi } from 'vitest'
import { McpProgress } from '../../../src/main/providers/mcpProgress'

it('falls back to the last live call without crossing runs or publishing empty and repeated statuses', () => {
  const changed = vi.fn()
  const live = new McpProgress(changed)
  for (const id of ['a', 'b', 'c']) live.start('run', id, 'demo.' + id)
  live.start('other', 'a', 'other')
  live.update('run', 'a', 'Scanning\nfiles')
  live.update('run', 'a', 'Scanning files')
  live.update('run', 'b', '  ')
  live.update('run', 'b', 'Indexing')
  live.finish('run', 'c')
  expect(live.current('other')).toBeNull()
  expect(live.current('run')?.name).toBe('demo.b')
  live.finish('run', 'b')
  expect(live.current('run')).toEqual({ name: 'demo.a', summary: 'Scanning files' })
  live.clear('run')
  live.update('run', 'a', 'Late')
  expect(live.current('run')).toBeNull()
  expect(changed).toHaveBeenCalledTimes(4)
})

it('bounds untrusted progress and makes direction overrides visible', () => {
  const live = new McpProgress(() => {})
  live.start('r', 'a', 'demo.scan')
  live.update('r', 'a', 'Input\u202e' + 'x'.repeat(3000))
  const text = live.current('r')!.summary
  expect(text).not.toContain('\u202e')
  expect(text).toHaveLength(200)
})
