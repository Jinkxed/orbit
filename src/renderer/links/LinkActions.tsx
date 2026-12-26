import { Link2 } from 'lucide-react'
import type { NonSessionKind } from '../../shared/linkedWork'
import styles from './Links.module.css'

export type Address = { kind: NonSessionKind; objectKey: string } | { url: string }
export const CANCEL_LINK = 'orbit-cancel-link'
export const cancelPendingLink = () => window.dispatchEvent(new Event(CANCEL_LINK))
export const OPEN_LINK = 'orbit-open-object'
export const SHOW_LINKS = 'orbit-linked-work'
export const requestOpenLink = (url: string) => window.dispatchEvent(new CustomEvent(OPEN_LINK, { detail: url }))
export interface LinkRequest {
  address: Address
  title?: string
  candidates?: string[]
}
export const showLinks = (address: Address, title?: string, candidates?: string[]) =>
  window.dispatchEvent(new CustomEvent<LinkRequest>(SHOW_LINKS, { detail: { address, title, candidates } }))

/** Rows carry only their existing key. Resolve it on demand, never on render. */
export function LinkActions(props: Address) {
  return <button type="button" className={styles.trigger} title="Linked work · Copy Orbit Link" aria-label="Linked work"
    onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); showLinks(props) }}>
    <Link2 size={15} aria-hidden="true" />
  </button>
}
