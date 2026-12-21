// The terminal and usage can mount in either order. Only the floating figures read this height.
let height = ''
const corners = new Set<HTMLElement>()

export function setTerminalHeight(px: number | null): void {
  height = px === null ? '' : `${px}px`
  for (const corner of corners) corner.style.setProperty('--terminal-panel-height', height)
}

export function followTerminal(corner: HTMLElement): () => void {
  corners.add(corner)
  corner.style.setProperty('--terminal-panel-height', height)
  return () => {
    corners.delete(corner)
    corner.style.removeProperty('--terminal-panel-height')
  }
}
