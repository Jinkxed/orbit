/**
 * What a live probe may approve (TOOL-29 R13): a read of a probe skill's SKILL.md, or a probe skill's own command, each
 * checked in the shape its provider asks in, with exactly the arguments that operation takes. Anything else, an edit
 * naming a fixture SKILL.md included, is unexpected. Electron-free, so tests/main checks it without a live CLI.
 */
import { realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { basename, isAbsolute, resolve } from 'node:path'
import { isInside } from '../../src/main/paths'

/**
 * The probe skills' folders (their realpaths are compared), the only commands a probe skill runs, and the folders a
 * probe's command may run in (default: the roots).
 */
export interface ProbeFixtures {
  roots: readonly string[]
  commands: readonly string[]
  cwds?: readonly string[]
}

type Json = Record<string, unknown>
const asJson = (v: unknown): Json | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null)
/** The object's keys are all among `allowed`, and `required` is one of them. */
const onlyKeys = (o: Json, allowed: readonly string[], required: string): boolean => required in o && Object.keys(o).every((k) => allowed.includes(k))
const realOrNull = (path: string): string | null => {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** A folder that resolves, every link followed, to one of `folders` or inside one. */
function insideAny(path: unknown, folders: readonly string[]): boolean {
  if (typeof path !== 'string' || !isAbsolute(path)) return false
  const real = realOrNull(path)
  return real !== null && folders.some((f) => {
    const r = realOrNull(f)
    return r !== null && (real === r || isInside(r, real))
  })
}

/** A probe skill's SKILL.md: an absolute path that resolves, every link followed, inside one of the fixture roots. */
export function isFixtureSkill(path: unknown, fx: ProbeFixtures): boolean {
  if (typeof path !== 'string' || !isAbsolute(path) || basename(path) !== 'SKILL.md') return false
  const real = realOrNull(path)
  if (real === null || basename(real) !== 'SKILL.md') return false
  return fx.roots.some((root) => {
    const r = realOrNull(root)
    return r !== null && isInside(r, real)
  })
}

const isProbeCommand = (command: unknown, fx: ProbeFixtures): boolean => typeof command === 'string' && fx.commands.includes(command.trim())

/** Claude's can_use_tool (or Orbit's card for it): Read of a fixture SKILL.md, or Bash running exactly a probe command. */
function claudeAllows(tool: unknown, input: Json | null, fx: ProbeFixtures): boolean {
  if (!input) return false
  if (tool === 'Read') return onlyKeys(input, ['file_path', 'offset', 'limit'], 'file_path') && isFixtureSkill(input['file_path'], fx)
  if (tool === 'Bash') return onlyKeys(input, ['command', 'description', 'timeout'], 'command') && isProbeCommand(input['command'], fx)
  return false
}

/**
 * Codex's command approval, and no other permission request: a command (not input to a running terminal, nor one run
 * by hand) asking nothing more (no added permissions, no network), run in a fixture folder, that is exactly a probe
 * command, or that Codex parsed as one read of a fixture SKILL.md with no shell operator in it and that names that
 * very file. A file change is never a read.
 */
function codexAllows(method: unknown, params: Json | null, fx: ProbeFixtures): boolean {
  if (method !== 'item/commandExecution/requestApproval' || !params) return false
  if ((params['kind'] ?? 'command') !== 'command' || params['additionalPermissions'] != null || params['networkApprovalContext'] != null) return false
  const cwd = params['cwd']
  if (typeof cwd !== 'string' || !insideAny(cwd, fx.cwds ?? fx.roots)) return false
  const command = params['command']
  if (isProbeCommand(command, fx)) return true
  const actions = params['commandActions']
  if (typeof command !== 'string' || /[;&|`$<>\n]/.test(command) || !Array.isArray(actions) || actions.length !== 1) return false
  const action = asJson(actions[0])
  if (action?.['type'] !== 'read' || !isFixtureSkill(action['path'], fx)) return false
  // The command itself reads that file: one of its words after the first (quotes aside), from its folder, is it.
  const file = realOrNull(action['path'] as string)
  const words = command.split(/\s+/).slice(1).map((w) => w.replace(/^['"]+|['"]+$/g, ''))
  return words.some((word) => word !== '' && realOrNull(resolve(cwd, word)) === file)
}

/** Antigravity's tools a probe may run, each with its kind, the input keys it takes, and the one it must have. */
const AGY_TOOLS: Record<string, { kind: string; keys: readonly string[]; required: string }> = {
  read_file: { kind: 'read', keys: ['Path', 'StartLine', 'EndLine', 'toolSummary'], required: 'Path' },
  view_file: { kind: 'read', keys: ['AbsolutePath', 'StartLine', 'EndLine', 'toolSummary'], required: 'AbsolutePath' },
  run_command: { kind: 'execute', keys: ['CommandLine', 'WaitMsBeforeAsync', 'toolSummary'], required: 'CommandLine' },
}

/**
 * Antigravity's tool call (session/request_permission): a tool it recognizes (AGY_TOOLS), under its own kind, with only
 * the input keys that tool takes, its `args` (when given) the same as its rawInput; a read whose own path and every
 * location are fixture SKILL.md files, or a command line that is exactly a probe command.
 */
function agyAllows(toolCall: Json | null, fx: ProbeFixtures): boolean {
  const input = asJson(toolCall?.['rawInput'])
  if (!toolCall || !input) return false
  const tool = typeof toolCall['name'] === 'string' ? AGY_TOOLS[toolCall['name']] : undefined
  if (!tool || toolCall['kind'] !== tool.kind || !onlyKeys(input, tool.keys, tool.required)) return false
  if ('args' in toolCall && !isDeepStrictEqual(toolCall['args'], input)) return false
  if (tool.kind === 'execute') return isProbeCommand(input[tool.required], fx)
  const locations = Array.isArray(toolCall['locations']) ? toolCall['locations'] : []
  return [input[tool.required], ...locations.map((l) => asJson(l)?.['path'])].every((p) => isFixtureSkill(p, fx))
}

/**
 * Whether a probe may approve `request`, in any provider's shape: Claude's can_use_tool request or Orbit's card for it
 * (`tool_name`, `input`), Codex's or Antigravity's card (`method`, `params`), or Antigravity's raw tool call.
 */
export function probeAllows(request: unknown, fx: ProbeFixtures): boolean {
  const r = asJson(request)
  if (!r) return false
  if ('tool_name' in r) return claudeAllows(r['tool_name'], asJson(r['input']), fx)
  if (r['method'] === 'session/request_permission') return agyAllows(asJson(asJson(r['params'])?.['toolCall']), fx)
  if ('method' in r) return codexAllows(r['method'], asJson(r['params']), fx)
  if ('kind' in r && 'rawInput' in r) return agyAllows(r, fx)
  return false
}
