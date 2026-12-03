import type { ToolKind } from '../../thread/toolViews'
import type { ThemeDef } from '../core'
import type { IconRef, IconThemeData } from './types'

/**
 * Orbit's built-in icon themes, written once: each kind of file has a glyph and a hue, and the tables below say
 * which names, prefixes, suffixes and extensions are that kind. `Minimal` keeps the glyphs and drops the hues;
 * `Colored` keeps both. The result is plain data, the same shape a theme file has.
 */
const KINDS = {
  typescript: { icon: 'file-code', hue: 'blue' },
  react: { icon: 'file-code', hue: 'sky' },
  javascript: { icon: 'file-code', hue: 'amber' },
  code: { icon: 'file-code', hue: 'emerald' },
  shell: { icon: 'terminal', hue: 'emerald' },
  json: { icon: 'brackets', hue: 'amber' },
  markdown: { icon: 'file-text', hue: 'sky' },
  text: { icon: 'file-text' },
  css: { icon: 'palette', hue: 'lilac' },
  html: { icon: 'browser', hue: 'orange' },
  config: { icon: 'settings' },
  image: { icon: 'image', hue: 'pink' },
  database: { icon: 'database', hue: 'lilac' },
  git: { icon: 'git', hue: 'red' },
  package: { icon: 'package', hue: 'red' },
  lock: { icon: 'lock', hue: 'amber' },
  folder: { icon: 'folder', hue: 'sand' },
  codeFolder: { icon: 'folder-code', hue: 'emerald' },
  testFolder: { icon: 'folder-code', hue: 'sky' },
  docsFolder: { icon: 'folder', hue: 'blue' },
  toolFolder: { icon: 'folder', hue: 'orange' },
  file: { icon: 'file' },
} satisfies Record<string, IconRef>

type Kind = keyof typeof KINDS

const FOLDERS: Record<string, Kind> = {
  src: 'codeFolder',
  lib: 'codeFolder',
  app: 'codeFolder',
  tests: 'testFolder',
  test: 'testFolder',
  __tests__: 'testFolder',
  docs: 'docsFolder',
  '.claude': 'toolFolder',
  '.github': 'toolFolder',
  '.vscode': 'toolFolder',
}

const NAMES: Record<string, Kind> = {
  'package.json': 'package',
  'cargo.toml': 'package',
  'go.mod': 'package',
  'pyproject.toml': 'package',
  gemfile: 'package',
  'pnpm-lock.yaml': 'lock',
  'package-lock.json': 'lock',
  'yarn.lock': 'lock',
  'cargo.lock': 'lock',
  'go.sum': 'lock',
  '.env': 'lock',
  dockerfile: 'config',
  makefile: 'shell',
  license: 'text',
}

/** Families of config files: tsconfig.web.json, .eslintrc.cjs, .env.local, .gitignore. */
const PREFIXES: Record<string, Kind> = {
  tsconfig: 'config',
  jsconfig: 'config',
  '.eslintrc': 'config',
  '.prettierrc': 'config',
  '.env.': 'lock',
  '.git': 'git',
}

/** Tool configs written in a code language: vite.config.ts, electron.vite.config.ts. */
const SUFFIXES: Record<string, Kind> = {
  '.config.ts': 'config',
  '.config.mts': 'config',
  '.config.js': 'config',
  '.config.mjs': 'config',
  '.config.cjs': 'config',
}

const EXTENSIONS: Record<string, Kind> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'react',
  jsx: 'react',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'code',
  rs: 'code',
  go: 'code',
  swift: 'code',
  kt: 'code',
  java: 'code',
  rb: 'code',
  c: 'code',
  h: 'code',
  cpp: 'code',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  json: 'json',
  jsonc: 'json',
  jsonl: 'json',
  md: 'markdown',
  mdx: 'markdown',
  txt: 'text',
  pdf: 'text',
  log: 'text',
  csv: 'text',
  css: 'css',
  scss: 'css',
  sass: 'css',
  less: 'css',
  html: 'html',
  htm: 'html',
  xml: 'html',
  yaml: 'config',
  yml: 'config',
  toml: 'config',
  ini: 'config',
  plist: 'config',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  svg: 'image',
  ico: 'image',
  icns: 'image',
  sql: 'database',
  sqlite: 'database',
  db: 'database',
  lock: 'lock',
  pem: 'lock',
  key: 'lock',
}

const TOOLS: Record<ToolKind, IconRef> = {
  read: { icon: 'file-text', hue: 'sky' },
  edit: { icon: 'file', hue: 'blue' },
  search: { icon: 'search', hue: 'sky' },
  list: { icon: 'folder', hue: 'sand' },
  command: { icon: 'terminal', hue: 'emerald' },
  web: { icon: 'globe', hue: 'blue' },
  agent: { icon: 'people', hue: 'lilac' },
  plan: { icon: 'checklist', hue: 'amber' },
  other: { icon: 'tool' },
}

/** The tables as theme data, in the key grammar a theme file uses; `colored` false drops every hue. */
function build(colored: boolean): IconThemeData {
  const value = (r: IconRef) => (colored && r.hue ? `${r.icon} ${r.hue}` : r.icon)
  const entries = (table: Record<string, Kind>, key: (k: string) => string) =>
    Object.entries(table).map(([k, kind]) => [key(k), value(KINDS[kind])] as const)
  return Object.fromEntries([
    ['*', value(KINDS.file)],
    ['*/', value(KINDS.folder)],
    ...entries(FOLDERS, (k) => `${k}/`),
    ...entries(NAMES, (k) => k),
    ...entries(PREFIXES, (k) => `${k}*`),
    ...entries(SUFFIXES, (k) => `*${k}`),
    ...entries(EXTENSIONS, (k) => `*.${k}`),
    ...Object.entries(TOOLS).map(([k, r]) => [`tool:${k}`, value(r)] as const),
  ])
}

/** The built-in icon themes, `default` first. */
export const ICON_THEMES: ThemeDef<IconThemeData>[] = [
  { id: 'default', label: 'Minimal', level: 'icon', data: build(false) },
  { id: 'colored', label: 'Colored', level: 'icon', data: build(true) },
]
