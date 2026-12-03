/** `list` with `id` moved to index `to`, clamped to the list: how a tab strip reorders its tabs. */
export function moveTo(list: string[], id: string, to: number): string[] {
  const rest = list.filter((x) => x !== id)
  rest.splice(Math.max(0, Math.min(to, rest.length)), 0, id)
  return rest
}
