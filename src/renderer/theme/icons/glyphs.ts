import {
  AppWindow,
  Braces,
  CopyCheck,
  Database,
  File,
  FileCode,
  FileText,
  Folder,
  FolderCode,
  GitBranch,
  Globe,
  Image,
  Lock,
  Package,
  Palette,
  Search,
  Settings,
  Terminal,
  Users,
  Wrench,
} from 'lucide-react'
import type { ComponentType, SVGProps } from 'react'

type Glyph = ComponentType<SVGProps<SVGSVGElement>>

/**
 * The glyphs an icon theme can name, by icon id, all lucide icons. Theme files name these ids, so they are a public
 * list: add ids freely, never rename or remove one. An id not listed here draws `file`.
 *
 * file, file-text, file-code, folder, folder-code, terminal, brackets, palette, browser, settings, image, database,
 * git, package, lock, search, globe, people, checklist, tool
 */
export const ICONS: Record<string, Glyph> = {
  file: File,
  'file-text': FileText,
  'file-code': FileCode,
  folder: Folder,
  'folder-code': FolderCode,
  terminal: Terminal,
  brackets: Braces,
  palette: Palette,
  browser: AppWindow,
  settings: Settings,
  image: Image,
  database: Database,
  git: GitBranch,
  package: Package,
  lock: Lock,
  search: Search,
  globe: Globe,
  people: Users,
  checklist: CopyCheck,
  tool: Wrench,
}

/** The hues an icon may take; each is a `--icon-hue-*` token in hues.css. */
export const HUES = new Set(['blue', 'sky', 'amber', 'emerald', 'lilac', 'pink', 'orange', 'red', 'sand'])
