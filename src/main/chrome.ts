import { homedir } from 'node:os'
import { join } from 'node:path'
import { onUnlessOff } from '../shared/onOff'
import { isExecutable } from './providers/common'

/** Google Chrome's program, in the system Applications folder or the user's own. */
const CHROME_PROGRAMS = ['/Applications', join(homedir(), 'Applications')].map((dir) => join(dir, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'))

/** Whether Google Chrome is installed: its program is at one of `programs` (CHROME_PROGRAMS), as for every app Orbit detects. */
export const chromeInstalled = (programs: readonly string[] = CHROME_PROGRAMS): boolean => programs.some(isExecutable)

/**
 * A run's Chrome (RunConfig.chrome) from its provider's stored setting: off when Chad turned it off; on when the
 * setting is on and Chrome is installed; undefined, left to the provider's own configuration, when Chrome is not
 * installed, so a session never asks for a browser that is not there.
 */
export function chromeFor(stored: string | null | undefined, installed: boolean): boolean | undefined {
  if (!onUnlessOff(stored)) return false
  return installed ? true : undefined
}
