import type { TerminalManager } from './manager'

/**
 * The smoke check's terminal step: a shell runs in a pty through the host and its output comes back (the build's
 * node-pty, its spawn helper and the utility process, end to end). Waits on the shell itself, which exits once it has
 * printed. Resolves whether it worked.
 */
export async function terminalWorks(terminals: TerminalManager, folder: string): Promise<boolean> {
  let ended!: () => void
  const done = new Promise<void>((resolve) => (ended = resolve))
  const env = { PATH: '/usr/bin:/bin', TERM: 'xterm-256color' }
  const t = terminals.open('orbit-smoke', 'shell', { file: '/bin/zsh', args: ['-f'], cwd: folder, env }, { cols: 80, rows: 24 }, ended)
  terminals.input(t.id, 'echo "ORBIT_""TTY_OK"; exit 0\r')
  await done
  const ok = terminals.find('orbit-smoke', 'shell')?.exitCode === 0 && terminals.replay(t.id).includes('ORBIT_TTY_OK')
  await terminals.close(t.id)
  return ok
}
