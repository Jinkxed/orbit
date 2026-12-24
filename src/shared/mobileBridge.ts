// Pairing material stays in the Mac helper. The renderer only sees the grant's state.
export type MobileState = 'unavailable' | 'off' | 'pairing' | 'restoring' | 'offline' | 'home' | 'session'
// retrying: a restoring connection waiting to try again by itself after the phone helper stopped; Reconnect tries now.
export interface MobileStatus { state: MobileState; revision: number; interactive?: boolean; workEnabled?: boolean; retrying?: boolean }
export type MobileAction = 'enableControls' | 'disableControls' | 'pair' | 'cancel' | 'reconnect' | 'revoke'

/** Orbit Home pairing on this Mac, separate from providers’ own phone connections. */
export interface MobileSurface {
  mobile: {
    status(): Promise<MobileStatus>
    act(action: MobileAction, revision: number): Promise<void>
  }
}
