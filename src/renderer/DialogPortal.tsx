import * as Dialog from '@radix-ui/react-dialog'
import { useSetupCovers } from './state/covered'

/**
 * Radix's Dialog.Portal for every Orbit dialog, left out while setup covers the app: a modal dialog renders under
 * document.body, outside the inert shell, and would keep the focus and the pointer from the setup page. Whatever opened
 * it keeps its own state (a composer draft included), so the dialog shows again, from the start, once setup is done.
 */
export function DialogPortal(props: Dialog.DialogPortalProps) {
  return useSetupCovers() ? null : <Dialog.Portal {...props} />
}
