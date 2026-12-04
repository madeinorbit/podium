/**
 * THE HOME REQUESTS (credential management §8 "What Podium leaves on
 * machines, and cleanup" and §10 "Homes"; epic plan Task 8).
 *
 * The server asks for a home to exist (`homeEnsureRequest`, before a sign-in
 * or a session on a credential), for one to go (`homeRemoveRequest`, when the
 * credential is removed everywhere), and for a login file propagation copied
 * to go (`credentialRemoveRequest`). Every one answers, so the server's
 * placement records move only on the machine's confirmation. Sent only to a
 * daemon that offered `CAP_HARNESS_HOMES`.
 */

import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  claudeLoginFileRemovalError,
  credentialFileReader,
  declaredValue,
  harnessHomeEnv,
  manifestFor,
  resolveCredentialFilePath,
} from '@podium/harness'
import { createLogger } from '@podium/logger'
import type { CredentialRemoveOutcome, HomeHarness } from '@podium/protocol'
import { resolveManagementAccount, resolveManagementCredentialHome } from '../harness-management'
import { signOutOfHome } from '../homes/sign-out'
import type { ControlHandlers, DaemonContext } from './context'
import { reportInventory } from './inventory'

const log = createLogger('daemon:homes')

const NO_HOMES = 'Podium on this machine keeps no harness homes.'

/** Publish the inventory again: its `logins` changed. Never fails a reply. */
function republish(ctx: DaemonContext): void {
  if (!ctx.harnessRuntime) return
  void reportInventory(ctx, { rebuild: true }).catch((err: unknown) =>
    log.warn('inventory after a home change failed', { err }),
  )
}

export const homeHandlers: Pick<
  ControlHandlers,
  'homeEnsureRequest' | 'homeRemoveRequest' | 'credentialRemoveRequest'
> = {
  homeEnsureRequest: (ctx, msg) => {
    void (async () => {
      if (!ctx.homes) {
        ctx.send({ type: 'homeEnsureResult', requestId: msg.requestId, ok: false, error: NO_HOMES })
        return
      }
      try {
        const { home, created } = await ctx.homes.ensure(msg.credentialId, msg.harness)
        ctx.send({
          type: 'homeEnsureResult',
          requestId: msg.requestId,
          ok: true,
          homeId: home.homeId,
          created,
        })
        if (created) republish(ctx)
      } catch (error) {
        ctx.send({
          type: 'homeEnsureResult',
          requestId: msg.requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
  },

  homeRemoveRequest: (ctx, msg) => {
    void (async () => {
      if (!ctx.homes) {
        ctx.send({ type: 'homeRemoveResult', requestId: msg.requestId, ok: false, error: NO_HOMES })
        return
      }
      try {
        // The vendor's sign-out first, when asked (Task 9). A failed one does
        // not keep the home: deleting it still ends the login on this machine.
        const home = msg.signOut ? ctx.homes.get(msg.homeId) : undefined
        if (home) {
          const signedOut = await signOutOfHome(ctx, home)
          if (!signedOut.ok) {
            log.warn('the sign-out in a home failed; removing the home anyway', {
              homeId: msg.homeId,
              error: signedOut.error,
            })
          }
        }
        const { removed, freedBytes } = await ctx.homes.remove(msg.homeId)
        ctx.send({
          type: 'homeRemoveResult',
          requestId: msg.requestId,
          ok: true,
          removed,
          freedBytes,
        })
        if (removed) {
          log.info('removed a harness home', { homeId: msg.homeId, freedBytes })
          republish(ctx)
        }
      } catch (error) {
        ctx.send({
          type: 'homeRemoveResult',
          requestId: msg.requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
  },

  credentialRemoveRequest: (ctx, msg) => {
    void removePropagatedLogin(ctx, msg.harness, msg.fingerprint).then(({ outcome, error }) => {
      ctx.send({
        type: 'credentialRemoveResult',
        requestId: msg.requestId,
        outcome,
        ...(error ? { error } : {}),
      })
      if (outcome === 'removed') republish(ctx)
    })
  },
}

/**
 * Remove the login file propagation copied for `harness`, only while the login
 * it holds still has `fingerprint`.
 *
 * Where propagation wrote it: the machine's own login. That is the harness's
 * own directory under the account's credential home, by the file's declared
 * default location (`realHome`, no directory variable followed), or the
 * Podium home where only Podium's install runs the harness (POD-7815). Only the one
 * allowlisted (`propagatable`) file goes; Claude Code's state file and
 * anything else stay. A login someone signed in to since has another
 * fingerprint, or none, and is left as it is.
 */
export async function removePropagatedLogin(
  ctx: Pick<DaemonContext, 'accountHome' | 'homeDir' | 'homes' | 'harnessRuntime'>,
  harness: HomeHarness,
  fingerprint: string,
): Promise<{ outcome: CredentialRemoveOutcome; error?: string }> {
  const manifest = manifestFor(harness)
  const section = manifest ? declaredValue(manifest.credentials) : undefined
  const file = section?.files.find((candidate) => candidate.propagatable)
  if (!section || !file) return { outcome: 'failed', error: `${harness} has no login file` }
  const removalError = claudeLoginFileRemovalError(harness, process.platform)
  if (removalError) return { outcome: 'failed', error: removalError }
  const home = resolveManagementCredentialHome(ctx) ?? homedir()
  const ownLoginDir = (await resolveManagementAccount(ctx))?.ownLoginHomes?.[harness]
  const homeEnv = ownLoginDir ? harnessHomeEnv(harness, ownLoginDir) : undefined
  const path = resolveCredentialFilePath(
    file,
    home,
    homeEnv ? { env: homeEnv } : { realHome: true },
  )
  let present: string | undefined
  try {
    present = section.identity(credentialFileReader(section, home, homeEnv ?? {}))?.fingerprint
  } catch {
    present = undefined
  }
  if (!existsSync(path)) return { outcome: 'absent' }
  if (present !== fingerprint) return { outcome: 'changed' }
  try {
    await rm(path, { force: true })
    return { outcome: 'removed' }
  } catch (error) {
    return { outcome: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}
