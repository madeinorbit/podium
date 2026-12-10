/**
 * THE HOME REQUEST (credential management §8 "What Podium leaves on machines,
 * and cleanup" and §10 "Homes"; epic plan Task 8).
 *
 * The server asks for a home to exist (`homeEnsureRequest`, before a sign-in
 * or a session on a credential). Removing a home and a login file propagation
 * copied are machine commands (`home.remove`, `login.remove`, POD-8075,
 * `../machine-commands/removals.ts`), which call {@link removePropagatedLogin}
 * and the home registry here.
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
import type { HomeHarness } from '@podium/protocol'
import { resolveManagementAccount, resolveManagementCredentialHome } from '../harness-management'
import type { ControlHandlers, DaemonContext } from './context'
import { reportInventory } from './inventory'

const log = createLogger('daemon:homes')

const NO_HOMES = 'Podium on this machine keeps no harness homes.'

/** Publish the inventory again: its `logins` changed. Never fails a reply. */
export function republish(ctx: DaemonContext): void {
  if (!ctx.harnessRuntime) return
  void reportInventory(ctx, { rebuild: true }).catch((err: unknown) =>
    log.warn('inventory after a home change failed', { err }),
  )
}

export const homeHandlers: Pick<ControlHandlers, 'homeEnsureRequest'> = {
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
): Promise<{ outcome: 'removed' | 'absent' | 'changed' | 'failed'; error?: string }> {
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
