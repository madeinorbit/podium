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
 * A global context may write only `meta`, `server_secrets`,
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
    }
  | { readonly kind: 'global' }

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
): Extract<StoreContext, { kind: 'workspace' }> {
  if (pass !== mintedSystemWrite) throw new Error('not the minted system write pass')
  return Object.freeze({ kind: 'workspace', workspaceId, systemWrite: pass })
}

/** The context of work that belongs to no workspace. */
export const GLOBAL_CONTEXT: StoreContext = Object.freeze({ kind: 'global' })

/** The context of `workspaceId`'s work. */
export function workspaceContext(
  workspaceId: WorkspaceId,
): Extract<StoreContext, { kind: 'workspace' }> {
  return Object.freeze({ kind: 'workspace', workspaceId })
}
