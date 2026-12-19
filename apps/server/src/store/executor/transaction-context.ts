import type { WorkspaceId } from '@podium/model'

/**
 * WHAT A TRANSACTION IS FOR [POD-6959 design 2.4, contract C3]: one workspace,
 * or the install as a whole.
 *
 * Every transaction frame records one. A repository's transaction runner opens
 * with its handle's context; a caller that names none opens a global
 * transaction at the root and joins whatever is open when nested. The join rules
 * are {@link assertJoinable}'s. A driver reads the context at `begin` through
 * `currentStoreContext()` (POD-6958's Postgres driver takes the workspace's write
 * lock from it), and the per-workspace write slot reads it at admission.
 *
 * A global context may write only `meta`, `server_secrets`, the install vault's key row
 * `install_vault_key` (POD-8454),
 * the job queue `jobs` (POD-7291), operational `member_window_presence` leases (POD-7342),
 * account and pairing budgets `counted_limits` (POD-7831),
 * and the provisioning insert of a workspace's
 * `sync_feed` row (C3).
 */
export type StoreContext =
  | {
      readonly kind: 'workspace'
      readonly workspaceId: WorkspaceId
      /**
       * A SYSTEM WRITE (POD-8490): the lifecycle's and the platform's own writes to a
       * workspace, which pass its suspension. The write still takes the workspace's lock (on
       * Postgres `FOR UPDATE` on its `sync_feed` row), so it serialises with every other
       * writer; it is only not refused while `sync_feed.suspended_level` is set. Absent on
       * every other transaction. See {@link SystemWrite}.
       */
      readonly systemWrite?: SystemWrite
      /** Package rows and their resume cursor must commit in one bounded write. */
      readonly importPart?: boolean
      /**
       * THIS PROCESS'S LIVE OWNERSHIP OF THE WORKSPACE (POD-8469): one cell per workspace store,
       * shared by every context its handles make. While it holds an epoch, every write
       * transaction of the workspace is FENCED: its lock checks that `sync_feed.live_epoch` is
       * still that epoch, ordinary and system writes alike. Absent, or holding none (an `api`
       * process, the background worker, a workspace not live here): today's lock.
       */
      readonly owner?: LiveOwnership
    }
  | { readonly kind: 'global' }

/**
 * WHAT A WRITE OF THE WORKSPACE IS FENCED WITH (POD-8469), as {@link LiveOwnership.fence}
 * answers it: nothing (not live here), the epoch the lock compares, or a refusal without a
 * round trip once the workspace was lost.
 */
export type OwnerFence =
  | { readonly kind: 'none' }
  | { readonly kind: 'held'; readonly epoch: number }
  | { readonly kind: 'lost'; readonly epoch: number }

const NOT_FENCED: OwnerFence = Object.freeze({ kind: 'none' })

/**
 * THE OWNER NUMBER THIS PROCESS HOLDS A WORKSPACE LIVE AT (POD-8469; `store/live-holder.ts`).
 *
 * The live load sets it with the epoch its compare-and-set on `sync_feed` returned
 * ({@link take}); the live composition's close clears it ({@link release}). In between, the
 * drivers fence every write of the workspace with it: Postgres in its workspace lock statement,
 * SQLite inside the write transaction before its first write. A fenced write that finds another
 * epoch marks the cell lost ({@link lose}): the listener given to {@link take} runs once (the
 * live host drains the workspace), and every later write of the workspace in this process is
 * refused at once, until the close releases it.
 *
 * Process memory about what this process holds, not a copy of a row: the row's epoch is read
 * by the fence on every write.
 */
export class LiveOwnership {
  private held: number | undefined
  private lostEpoch: number | undefined
  private onLost: (() => void) | undefined

  /** The fence a write of the workspace takes now. */
  fence(): OwnerFence {
    if (this.lostEpoch !== undefined) return { kind: 'lost', epoch: this.lostEpoch }
    if (this.held !== undefined) return { kind: 'held', epoch: this.held }
    return NOT_FENCED
  }

  /** The epoch held, while it is held and not lost. */
  get epoch(): number | undefined {
    return this.lostEpoch === undefined ? this.held : undefined
  }

  /** Whether the workspace was lost and its close has not released it yet. */
  get lost(): boolean {
    return this.lostEpoch !== undefined
  }

  /** The live load took the workspace at `epoch`; `onLost` runs once if it is lost. */
  take(epoch: number, onLost: () => void): void {
    this.held = epoch
    this.lostEpoch = undefined
    this.onLost = onLost
  }

  /**
   * Another process holds the workspace now: refuse every later write here and tell the
   * listener, once. Only the epoch still held is lost: a refusal that names an older one (a
   * write that began before a newer take) changes nothing.
   */
  lose(epoch?: number): void {
    if (this.held === undefined || this.lostEpoch !== undefined) return
    if (epoch !== undefined && epoch !== this.held) return
    this.lostEpoch = this.held
    const listener = this.onLost
    this.onLost = undefined
    // Not inside the refused write's own call: the listener drains the workspace.
    if (listener) queueMicrotask(listener)
  }

  /** The live composition closed: its writes are not fenced any more. */
  release(): void {
    this.held = undefined
    this.lostEpoch = undefined
    this.onLost = undefined
  }
}

declare const SYSTEM_WRITE: unique symbol

/**
 * THE PASS OF A SYSTEM WRITE (POD-8490, POD-7368 Q4). One value per process, minted once by
 * `apps/server/src/workspace-lifecycle.ts` ({@link mintSystemWrite}) and handed only to the
 * lifecycle's own functions and to the job runner for kinds that run while a workspace is
 * suspended. It is not part of any request's context: `workspace-lifecycle.test.ts` lists every
 * file that imports it against a fixed allowlist. The drivers compare a context's pass with the
 * minted value ({@link passesSuspension}), so a pass made any other way (a cast) passes nothing.
 */
export interface SystemWrite {
  readonly [SYSTEM_WRITE]: 'system-write'
}

let mintedSystemWrite: SystemWrite | undefined

/**
 * Mint this process's {@link SystemWrite}. Called once, by `workspace-lifecycle.ts` at module
 * load; a second call throws, so no other module can hold a pass of its own.
 */
export function mintSystemWrite(): SystemWrite {
  if (mintedSystemWrite !== undefined) {
    throw new Error('the system write pass is minted once, by workspace-lifecycle.ts')
  }
  mintedSystemWrite = Object.freeze({ systemWrite: true }) as unknown as SystemWrite
  return mintedSystemWrite
}

/** Whether `context` is a workspace's system write: one the suspension check lets through. */
export function passesSuspension(context: StoreContext | undefined): boolean {
  return (
    context?.kind === 'workspace' &&
    context.systemWrite !== undefined &&
    context.systemWrite === mintedSystemWrite
  )
}

/** The context of a system write to `workspaceId` (see {@link SystemWrite}). */
export function systemWriteContext(
  workspaceId: WorkspaceId,
  pass: SystemWrite,
  importPart = false,
): Extract<StoreContext, { kind: 'workspace' }> {
  if (pass !== mintedSystemWrite) throw new Error('not the minted system write pass')
  return Object.freeze({ kind: 'workspace', workspaceId, systemWrite: pass, importPart })
}

/** The context of work that belongs to no workspace. */
export const GLOBAL_CONTEXT: StoreContext = Object.freeze({ kind: 'global' })

/** The context of `workspaceId`'s work; fenced by `owner` while it holds an epoch. */
export function workspaceContext(
  workspaceId: WorkspaceId,
  owner?: LiveOwnership,
): Extract<StoreContext, { kind: 'workspace' }> {
  return Object.freeze(
    owner === undefined
      ? { kind: 'workspace', workspaceId }
      : { kind: 'workspace', workspaceId, owner },
  )
}

/** The fence of a write in `context` (POD-8469): none outside a workspace or without an owner. */
export function ownerFenceOf(context: StoreContext | undefined): OwnerFence {
  return context?.kind === 'workspace' && context.owner !== undefined
    ? context.owner.fence()
    : NOT_FENCED
}
