import type { Attribution, SessionId } from '@podium/model'
import type { DaemonPtyOutputMetadata } from '../binary-envelope'
import type { DaemonTerminalInputReceipt } from '../terminal-input'
import type { ObservationInputOrigin } from './runtime-state'

/**
 * A daemon's PTY output as the server's gateway routes it, once decoded from its binary frame:
 * the bytes and their session, never re-encoded on the way to the client sockets.
 */
export type DaemonPtyOutputBatch =
  | {
      /** Absent on existing data batches; pictures always carry a discriminator. */
      readonly type?: 'ptyOutput'
      readonly sessionId: SessionId
      readonly sourceFrames: number
      /** Immutable after delivery: local routing and replay may retain this exact view. */
      readonly bytes: Uint8Array
    }
  | {
      readonly type: 'ptyPicture'
      readonly sessionId: SessionId
      readonly reason: Exclude<
        Extract<DaemonPtyOutputMetadata, { type: 'ptyPicture' }>['reason'],
        'end'
      >
      readonly cols: number
      readonly rows: number
      /** Immutable after delivery, like data. Pictures are not source frames or activity. */
      readonly bytes: Uint8Array
    }

/** Canonical server-to-daemon PTY input after authority and origin are resolved. */
export interface DaemonPtyInputBatch {
  readonly input?: DaemonTerminalInputReceipt
  readonly sessionId: SessionId
  readonly inputOrigin: ObservationInputOrigin
  readonly attribution?: Attribution
  /** Immutable after delivery; a capable transport forwards these bytes unchanged. */
  readonly bytes: Uint8Array
}
