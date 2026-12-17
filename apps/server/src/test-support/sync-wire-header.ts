/** The header every client app sends on a sync request since wire 7 (`client-core`'s
 *  `http-sources.ts`): a request without it states wire 6, below the window, and is refused. */
import { CLIENT_WIRE_VERSION, SYNC_WIRE_VERSION_HEADER } from '@podium/protocol'

export const SYNC_WIRE_HEADERS: Readonly<Record<string, string>> = {
  [SYNC_WIRE_VERSION_HEADER]: String(CLIENT_WIRE_VERSION),
}

/** `init` with {@link SYNC_WIRE_HEADERS} added; headers `init` names win. */
export function withSyncWire(init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: { ...SYNC_WIRE_HEADERS, ...Object.fromEntries(new Headers(init.headers)) },
  }
}
