import { FileIcon, ToolKindIcon } from '../theme/icons'
import type { ToolView } from './toolViews'

/** A tool call's icon: its file's when it acts on one file, else what the call did (ran, searched, fetched). */
export function ToolIcon({ view }: { view: ToolView }) {
  return view.file && view.target ? <FileIcon path={view.target} size="xs" /> : <ToolKindIcon kind={view.kind} size="xs" />
}
