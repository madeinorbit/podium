/**
 * THE LIVE DIRECTORY'S PARTS OF ONE SERVER PROCESS (POD-9106), composed once at start
 * (`server.ts`): the connect keys, the slot list, the machine process's own slot and its token
 * check, the directory's ports on an api process, and the operator take on a machine process.
 */
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import { SELF_HOSTED_SLOT } from '@podium/protocol'
import type { LinkHolderPipe } from '../modules/machine-queries/pipe'
import { INTERNAL_URL_ENV } from '../modules/machine-queries/pipe'
import type { TakeAnswer } from '../operator-routes'
import type { ServerMode } from '../server-mode'
import type { LiveHolderRow } from '../store/live-holder'
import { HostRefusal } from '../workspace-host'
import {
  CONNECT_KEY_ENV,
  type ConnectGate,
  type ConnectKeys,
  connectKeysFromEnv,
  createConnectGate,
  generateConnectKey,
} from './connect-token'
import type { DirectoryPorts } from './directory'
import { type LiveSlots, liveSlotsFromEnv } from './slots'

const log = createLogger('server:live-directory')

/** How long the directory waits for a slot's readiness or a holder's `holds` answer. */
export const DIRECTORY_CALL_TIMEOUT_MS = 2_000
/** How long an operator take waits for the holder's drain. */
export const TAKE_RELEASE_TIMEOUT_MS = 60_000

export interface LiveDirectoryParts {
  readonly keys: ConnectKeys | undefined
  /** Hosted: the slot list, when the deployment sets it. */
  readonly slots: LiveSlots | undefined
  /** A process with the `machine` role: its own slot, when it has one. */
  readonly ownSlot: string | undefined
  /** Hosted: the path of its own slot's live base (`/live/<slot>`), for URLs it mints. */
  readonly ownBasePath: string | undefined
  /** A process with the `machine` role and keys: the first check of every live dial. */
  readonly gate: ConnectGate | undefined
  /** What a self-hosted server hands its machine child, so both check the same tokens. */
  readonly childEnv: Readonly<Record<string, string>>
}

/** Compose the parts from the environment. Malformed settings throw (the boot fails). */
export function liveDirectoryParts(input: {
  readonly mode: ServerMode
  readonly env: Readonly<Record<string, string | undefined>>
  readonly runsMachine: boolean
}): LiveDirectoryParts {
  const hosted = input.mode === 'hosted'
  // A self-hosted server makes a key for this start and hands it to its machine child, which
  // reads it from its environment like a hosted process.
  const keys =
    connectKeysFromEnv(input.env) ?? (hosted ? undefined : { current: generateConnectKey() })
  const slots = hosted ? liveSlotsFromEnv(input.env) : undefined
  let ownSlot: string | undefined
  if (input.runsMachine) {
    if (!hosted) ownSlot = SELF_HOSTED_SLOT
    else if (slots !== undefined) {
      const advertised = input.env[INTERNAL_URL_ENV]?.trim()
      ownSlot = advertised ? slots.byAddress(advertised)?.slot : undefined
      if (ownSlot === undefined)
        throw new Error(
          `a machine process must find its own ${INTERNAL_URL_ENV} among the addresses of PODIUM_LIVE_SLOTS`,
        )
    }
  }
  const gate =
    input.runsMachine && keys !== undefined && ownSlot !== undefined
      ? createConnectGate({
          keys,
          slot: ownSlot,
          // Hosted: required. Self-hosted: checked until the release that bumps the wire versions.
          mode: hosted ? 'required' : 'checked',
          edition: input.mode,
          onRefused: (reason, path) =>
            log.info('a live dial was refused its connect token', { reason, path }),
        })
      : undefined
  if (hosted && input.runsMachine && gate === undefined)
    log.warn(
      `live dials are not bound by a connect token: set ${CONNECT_KEY_ENV} and PODIUM_LIVE_SLOTS (design POD-9105)`,
    )
  const ownBase = hosted && ownSlot !== undefined ? slots?.bySlot(ownSlot)?.base : undefined
  return {
    keys,
    slots,
    ownSlot,
    ownBasePath: ownBase === undefined ? undefined : new URL(ownBase).pathname.replace(/\/+$/, ''),
    gate,
    childEnv: !hosted && keys !== undefined ? { [CONNECT_KEY_ENV]: keys.current } : {},
  }
}

/** Run `call` with an abort at `ms`; any failure reads as `fallback`. */
async function bounded<T>(
  ms: number,
  fallback: T,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abort = new AbortController()
  const timer = setTimeout(
    () => abort.abort(new DOMException('the call timed out', 'TimeoutError')),
    ms,
  )
  try {
    return await call(abort.signal)
  } catch {
    return fallback
  } finally {
    clearTimeout(timer)
  }
}

/** The directory's ports on a hosted api process. */
export function directoryPorts(input: {
  readonly slots: LiveSlots
  readonly liveLimit: number
  readonly pipe: Pick<LinkHolderPipe, 'holds' | 'ready'>
  readonly heldPerAddress: () => Promise<ReadonlyMap<string, number>>
}): DirectoryPorts {
  const { pipe } = input
  return {
    slots: input.slots,
    liveLimit: input.liveLimit,
    heldPerAddress: input.heldPerAddress,
    ready: (slot) =>
      bounded(DIRECTORY_CALL_TIMEOUT_MS, false, async (signal) => {
        if (pipe.ready === undefined) return false
        const answer = await pipe.ready(slot.address, { signal })
        return answer.ready && answer.takes
      }),
    holds: (address, workspaceId, holder) =>
      bounded(DIRECTORY_CALL_TIMEOUT_MS, false, async (signal) => {
        const answer = await pipe.holds(address, { workspaceId, holder }, { signal })
        return answer.holder === holder && answer.loaded
      }),
  }
}

/** A hold the take keeps until its end. */
interface TakeHold {
  release(options?: { linger?: boolean }): void
}

/**
 * THE OPERATOR TAKE (design POD-9105 section 7): ask the holder to let go, then load the
 * workspace live here; the live load's holder check and compare-and-set decide.
 */
export async function operatorTake(
  input: {
    readonly holderId: string
    readonly pipe: Pick<LinkHolderPipe, 'release'>
    readonly readLease: (id: WorkspaceId) => Promise<LiveHolderRow | undefined>
    /** Take the data hold, then the live hold; throws the host's refusal. */
    readonly holdLive: (id: WorkspaceId) => Promise<readonly TakeHold[]>
  },
  id: WorkspaceId,
): Promise<TakeAnswer> {
  const lease = await input.readLease(id)
  const from = lease?.holder ?? null
  if (from === input.holderId) return { took: true, from }
  if (from !== null && lease?.address != null) {
    const release = input.pipe.release
    const released =
      release === undefined
        ? false
        : await bounded(TAKE_RELEASE_TIMEOUT_MS, false, async (signal) => {
            const answer = await release(
              lease.address as string,
              { workspaceId: id, holder: from },
              { signal },
            )
            return answer.released
          })
    log.info('the holder was asked to let go of a workspace', { workspaceId: id, from, released })
  }
  let holds: readonly TakeHold[]
  try {
    holds = await input.holdLive(id)
  } catch (error) {
    if (error instanceof HostRefusal) return { took: false, from, reason: error.code }
    throw error
  }
  // Lingering: the workspace stays loaded for its idle time, while its sockets redial here.
  for (const hold of [...holds].reverse()) hold.release()
  return { took: true, from }
}
