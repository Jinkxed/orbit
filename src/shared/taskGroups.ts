import { checkGroupLabel } from './board'
import { foldText } from './todos'

/** Group similar sorts at most this many open tasks in no group, the newest: one call's worth. */
export const GROUP_SIMILAR_MAX = 80

/** The tasks one screen_tasks call judges at most. */
export const SCREEN_CHUNK = 10

/** A group_tasks answer: `existing` names an existing group to add `ids` to, else null for a new group `name`. */
export interface GroupTasksOutput {
  groups: { name: string; ids: string[]; existing: string | null }[]
}

/** What to apply from a group_tasks answer: new groups with their tasks, and tasks joining existing groups. */
export interface GroupingPlan {
  create: { name: string; ids: string[] }[]
  join: { groupId: string; ids: string[] }[]
}

/**
 * What to apply from a group_tasks answer, never trusting it: an id that is not in `ungroupedOpen` is dropped (a
 * task already in a group never moves), and an id a kept group already took is dropped (a task is never in two
 * groups). A group joins an existing one when `existing`, or failing that its own name, matches an existing
 * group's name case-folded (foldText); one id is then enough. Otherwise it is a new group, kept with 2 or more ids and
 * a valid name (an out-of-bounds name drops the group; nothing is truncated); two new groups with one name merge. A
 * dropped group's ids stay free for a later group.
 */
export function planGrouping(out: GroupTasksOutput, ungroupedOpen: Set<string>, groups: { id: string; name: string }[]): GroupingPlan {
  const byName = new Map(groups.map((g) => [foldText(g.name), g.id]))
  const taken = new Set<string>()
  const create = new Map<string, { name: string; ids: string[] }>()
  const join = new Map<string, { groupId: string; ids: string[] }>()
  for (const g of out.groups) {
    const ids = [...new Set(g.ids)].filter((id) => ungroupedOpen.has(id) && !taken.has(id))
    const groupId = (g.existing !== null ? byName.get(foldText(g.existing)) : undefined) ?? byName.get(foldText(g.name))
    if (groupId !== undefined) {
      if (!ids.length) continue
      const target = join.get(groupId) ?? { groupId, ids: [] }
      target.ids.push(...ids)
      join.set(groupId, target)
    } else {
      let name: string
      try {
        name = checkGroupLabel(g.name)
      } catch {
        continue
      }
      const earlier = create.get(foldText(name))
      if (earlier ? !ids.length : ids.length < 2) continue
      if (earlier) earlier.ids.push(...ids)
      else create.set(foldText(name), { name, ids })
    }
    for (const id of ids) taken.add(id)
  }
  return { create: [...create.values()], join: [...join.values()] }
}
