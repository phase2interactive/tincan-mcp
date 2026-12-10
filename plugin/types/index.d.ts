export type Seat = {
  /** The seat token tincan_open or tincan_join returned. */
  token: string
  /** The room number, the token's prefix. */
  nameplate: string
  /** Loopback /unread of the local tincan process. */
  peekUrl: string
}

export type Room = {
  unread: number
  sessionState: string
  peerState: string
  /** The peer's display name, cleaned for display; absent until the peer joins. */
  peerName?: string
}

declare module 'claude-code' {
  interface PluginState {
    tincan: {
      seat: Seat | null
      room: Room | null
      /** Turns the mod started since the person last typed a prompt. */
      wakes: number
      /** A wake prompt is queued and its turn has not started yet. */
      isWaking: boolean
      /** The main loop is running a turn. */
      isBusy: boolean
    }
  }
}
