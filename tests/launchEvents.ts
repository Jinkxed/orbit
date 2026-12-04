import type { ChangeEvent } from '../src/shared/types'

/**
 * What main tells every window when its launch finishes, in the order it tells them: the events that make a page read
 * its early lists again. The IPC tests pin main to it, and the renderer tests' launching bridge replays it.
 */
export const AT_READY: ChangeEvent[] = [{ kind: 'goals' }, { kind: 'outside' }, { kind: 'board' }]
