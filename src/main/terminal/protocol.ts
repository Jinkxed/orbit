/**
 * Messages between Orbit's main process and its terminal host (host.ts), the utility process that owns every pty, so a
 * fault in the native pty module or a flood of output never stalls the main process. Plain structured-clone objects.
 */

/** What the main process asks of the host. */
export type ToHost =
  | { type: 'spawn'; id: string; file: string; args: string[]; cwd: string; cwdId?: string; env: Record<string, string>; cols: number; rows: number }
  | { type: 'visibility'; id: string; visible: boolean }
  | { type: 'input'; id: string; data: string }
  | { type: 'resize'; id: string; cols: number; rows: number }
  /** Ends one terminal: SIGHUP, as closing a terminal window does; SIGKILL for one that ignored it. */
  | { type: 'kill'; id: string; signal: 'SIGHUP' | 'SIGKILL' }
  /** A window cannot draw its output as fast as it comes: the pty stops being read until it catches up. */
  | { type: 'pause'; id: string }
  | { type: 'resume'; id: string }
  /** What the terminals run, read now (before Orbit ends idle ones); answered with `probed` once every change is sent. */
  | { type: 'probe'; seq: number }

/** What the host tells the main process. */
export type FromHost =
  | { type: 'spawned'; id: string; pid: number }
  /** It could not start (`posix_spawnp failed`, a missing folder). */
  | { type: 'failed'; id: string; message: string }
  /** Output since the last message, as the terminal wrote it (escape sequences and all). */
  | { type: 'data'; id: string; data: string }
  /** What it runs changed: the program in its foreground (`zsh`, `vim`), and whether its program has child processes. */
  | { type: 'activity'; id: string; foreground: string; children: boolean }
  | { type: 'exit'; id: string; exitCode: number; signal: number }
  | { type: 'probed'; seq: number }
