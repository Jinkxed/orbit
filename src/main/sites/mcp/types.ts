/**
 * What both agent CLIs give the site-MCP layer, in one shape: their servers with tools, and a tool's result. Each
 * CLI's client (claude.ts, codex.ts) maps its own answers into these, so contract.ts and the reader never branch on CLI.
 */
import { isRecord } from '../../../shared/guards'
import type { SiteCli } from '../../../shared/siteCollections'

export interface CliTool {
  /** The tool's name on its server (bare: no CLI namespace). */
  name: string
  /** MCP Tool.title (or annotations.title), when the CLI reports one. */
  title: string | null
  /** MCP destructiveHint; null when the server set none (MCP then defaults to true for a tool that is not read-only). */
  destructive: boolean | null
}

export interface CliServer {
  /** The name the CLI has it under, which calls name it by. */
  name: string
  /** connected; needs-auth (its sign-in is missing or expired); pending (still starting); unavailable (failed, off). */
  status: 'connected' | 'needs-auth' | 'pending' | 'unavailable'
  /** A claude.ai connector (signed in to on claude.ai, not in the CLI). */
  connector: boolean
  /** The server's own name (MCP serverInfo.name), once connected. */
  serverName: string | null
  /** Its tools; none until connected. */
  tools: CliTool[]
}

/** The server refused the call (a tool error) with its sentence, or the CLI did when the call never ran. */
export class ToolCallError extends Error {}

/** The text of a result's text blocks, joined: a refusal's sentence. */
export function resultText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => (isRecord(c) && c['type'] === 'text' && typeof c['text'] === 'string' ? c['text'].trim() : ''))
    .filter(Boolean)
    .join(' ')
}

/**
 * A tool's answer (MCP's CallToolResult, as either CLI hands it back) to what Orbit reads of it: its structuredContent.
 * A tool error throws a ToolCallError with the server's sentence.
 */
export function structuredResult(answer: unknown, tool: string): unknown {
  if (!isRecord(answer)) throw new ToolCallError(`${tool} answered with something Orbit cannot read.`)
  if (answer['isError'] === true) throw new ToolCallError(resultText(answer['content']) || `${tool} failed.`)
  return answer['structuredContent']
}

/** Calls one tool on one server through a CLI; resolves with its structuredContent. */
export type CallTool = (tool: string, args: Record<string, unknown>) => Promise<unknown>

/** One CLI, started for one read or change: its servers, and a tool call on one. close() stops what it started. */
export interface CliSession {
  /** Why this CLI cannot call tools for Orbit; null when it can. */
  cannotCall: string | null
  /**
   * Its servers. With `only`, the CLI may answer as soon as that server's status is known, and list no other (a change
   * needs none). `partial` says why the list may be missing servers (it could not tell it was whole), else null.
   */
  servers(only?: string): Promise<{ list: CliServer[]; partial: string | null }>
  call(server: string, tool: string, args: Record<string, unknown>): Promise<unknown>
  close(): Promise<void>
}

/** Starts `cli` for one read or change; null when it is not installed. Rejects when it could not start. */
export type OpenCli = (cli: SiteCli, signal: AbortSignal) => Promise<CliSession | null>
