import { register as registerConversation } from './conversation'
import { register as registerColor } from './color'
import { register as registerIcons } from './icons'
import { register as registerText } from './text'

/**
 * Registers every theme level with the core: each level folder exports one register(), called here once at
 * startup (main.tsx; tests/setup.ts for tests). A level that lands adds its line.
 */
export function registerLevels(): void {
  registerColor()
  registerText()
  registerIcons()
  registerConversation()
}
