/**
 * WHAT THE FRONT OF A HOSTED DEPLOYMENT MUST KNOW OF PODIUM (POD-9106; design "Direct machine
 * connections", POD-9105, sections 5 and 8): one exported list, so the generated front config
 * (podium-cloud, POD-9108) reads these values instead of copying them.
 *
 * - The live paths: the front passes `<base><live path>` to the slot's machine process after it
 *   strips `/live/<slot>`; every other path goes to an api process (`/feed` to a Sync process).
 * - The body limit per path, as the server itself refuses bodies (`edge-limits.ts`). Sockets
 *   pass through with no frame limit in the front: the server's own limits are the only ones
 *   ({@link FRONT_CONTRACT}.frames, for documentation and the front's tests).
 * - The paths the front answers 404 for (every process refuses them from the front as well).
 * - The close codes a live socket ends with.
 * - The query value of a dial's connect token, which the front must not log.
 */
import {
  CONNECT_TOKEN_QUERY,
  LIVE_BASE_PREFIX,
  LIVE_CLOSE_CODES,
  LIVE_PATH_PREFIXES,
  LIVE_SOCKET_PATHS,
  LIVE_WHERE_PATH,
} from '@podium/protocol'
import { MACHINE_UPLOAD_MAX_BYTES } from '@podium/protocol/daemon'
import { bodyLimit, MAX_REQUEST_BODY_BYTES } from '../edge-limits'
import { CLIENT_MESSAGE_BYTES, DAEMON_MESSAGE_BYTES } from '../gateway/socket-limits'
import { FRONT_REFUSED_PATHS } from './front-guard'

/** A request body limit: the longest matching prefix wins; `default` for every other path. */
export interface FrontBodyLimit {
  readonly prefix: string
  readonly maxBytes: number
}

/** The path prefixes whose body limit differs from the default one, with their limits. */
const BODY_LIMIT_PREFIXES = [
  '/sync/',
  '/bootstrap',
  '/import/v1/parts/',
  '/import/v1/transcripts/',
  '/import/v1/transcript-inventory',
  '/import/v1/begin',
  '/machine-upload/',
  '/trpc/sessions.uploadImage',
  '/trpc/files.write',
  '/trpc/sessions.create',
] as const

export const FRONT_CONTRACT = Object.freeze({
  liveWherePath: LIVE_WHERE_PATH,
  liveBasePrefix: LIVE_BASE_PREFIX,
  liveSocketPaths: LIVE_SOCKET_PATHS,
  livePathPrefixes: LIVE_PATH_PREFIXES,
  /** The Sync process's socket: any Sync process serves it. */
  feedPath: '/feed',
  connectTokenQuery: CONNECT_TOKEN_QUERY,
  refusedPaths: FRONT_REFUSED_PATHS,
  body: {
    defaultMaxBytes: bodyLimit('/'),
    /** The largest body any path takes: the front's ceiling. */
    ceilingBytes: Math.max(
      MAX_REQUEST_BODY_BYTES,
      ...BODY_LIMIT_PREFIXES.map((prefix) => bodyLimit(prefix)),
    ),
    byPrefix: BODY_LIMIT_PREFIXES.map(
      (prefix): FrontBodyLimit => ({ prefix, maxBytes: bodyLimit(prefix) }),
    ),
    machineUploadMaxBytes: MACHINE_UPLOAD_MAX_BYTES,
  },
  frames: {
    /** A daemon or machine link's largest frame, as the machine process refuses it. */
    daemonMaxBytes: DAEMON_MESSAGE_BYTES,
    /** A client socket's largest frame. */
    clientMaxBytes: CLIENT_MESSAGE_BYTES,
  },
  closeCodes: LIVE_CLOSE_CODES,
})
