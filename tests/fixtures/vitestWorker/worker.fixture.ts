import type { EventEmitter } from 'node:events'
import { appendFileSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('exercises the forked worker', async () => {
  const marker = process.env.ORBIT_VITEST_WORKER_MARKER!
  const mode = process.env.ORBIT_VITEST_WORKER_MODE
  let ipcErrors = 0
  process.on('uncaughtExceptionMonitor', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ERR_IPC_CHANNEL_CLOSED' && error.code !== 'EPIPE') return
    if (++ipcErrors === 1) appendFileSync(marker, `${error.code}\n`)
    // Bound the Vitest error-reporting loop if the worker guard regresses.
    if (ipcErrors === 32) process.kill(process.pid, 'SIGKILL')
  })
  process.once('disconnect', () => {
    process.nextTick(() => { throw new Error('The worker tried to report an error after disconnecting') })
  })
  writeFileSync(marker, `${process.pid}\n`)

  if (mode === 'signal') process.kill(process.pid, 'SIGKILL')
  if (mode === 'disconnect') {
    process.disconnect!()
    appendFileSync(marker, 'disconnect requested\n')
  }
  if (mode === 'hold' || mode === 'disconnect') await new Promise(() => {})
  expect(process.execArgv.some(arg => arg.endsWith('/vitestWorkerLifetime.cjs'))).toBe(false)
  const error = new Error('unrelated worker error')
  const events: EventEmitter = process
  let handled: unknown
  events.once('error', (value) => { handled = value })
  events.emit('error', error)
  expect(handled).toBe(error)
  expect(mode).toBe('pass')
})
