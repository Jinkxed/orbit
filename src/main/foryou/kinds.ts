/**
 * What the three task kinds mean, in words that fit any prompt that has to pick one (Tasks' add and edit ops, and the
 * housekeeping relabel of open tasks).
 */
export const KIND_DEFINITIONS = [
  '- yours: needs the person themself: a promise made to someone, a decision, a call or meeting, a deliverable they own.',
  '- agent: work an agent could do later in a session on its own: code, documents, research, a fix.',
  '- check: only confirms a change that was made: try it, look at it, verify it after an update or release, even when only the person can do it.',
  'When unsure between agent and check, a task that changes something is agent and one that only looks is check. Between yours and another kind, it is yours only in real doubt.',
].join('\n')
