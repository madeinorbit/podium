/**
 * A CLOUD MACHINE'S ENROLLMENT (POD-9344; design records docs/design/cloud-sandboxes.md 3.5 and
 * docs/design/cloud-machines.md 5.1, 5.8 and 9.2): `POST /internal/cloud-machines/enroll`.
 *
 * The control plane made a virtual machine, read its public key with `podium machine-key`, and
 * asks here for the join payload it passes to `podium join-config -` inside it. Podium answers for
 * a runtime id it stored itself, whose machine row is still `pending`: it mints a pairing code
 * that turns that row, and no other, into a machine with that key (`machines/enrollment.ts`).
 * A copy of the payload pairs nothing else: the private half of the key never left the machine.
 *
 * Every other case answers 404 `{}`, with no detail: a wrong token, an unknown or suspended
 * workspace, an unknown runtime or another workspace's, a machine enrolled, deleted or without an
 * owner, a key in the wrong form. 429 `{}` when the owner's mint budget is used up; the control
 * plane asks again. A new code deletes the machine's earlier unused one. The answer is never
 * logged.
 *
 * THE DAEMON'S VERSION (POD-9490). The answer also names the daemon release this server serves, so
 * the control plane can install it in the machine before the join. Below the server's wire window a
 * machine that never paired could not update itself: it has pinned no key to check an update with.
 *
 * UNBOUND by the edge and called with the callback token, like `operation-ended-route.ts`.
 */
import { createLogger } from '@podium/logger'
import { asWorkspaceId, type MachineId, type WorkspaceId } from '@podium/model'
import { InstallationPublicKeyField } from '@podium/protocol'
import { encodeJoin } from '@podium/runtime/join'
import { wssFrom } from '@podium/runtime/setup'
import { parseWirePublicKey } from '@podium/runtime/signing'
import { TRPCError } from '@trpc/server'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import type { PairingCodes } from '../machines/service'
import { hasCallbackToken } from './operation-ended-route'

const log = createLogger('server:cloud')

export const CLOUD_ENROLL_PATH = '/internal/cloud-machines/enroll'

export const CloudEnrollRequest = z.object({
  workspaceId: z.string().min(1).max(512),
  runtimeRef: z.string().min(1).max(512),
  /** `ed25519:` and 43 characters. */
  machinePublicKey: InstallationPublicKeyField,
})
export type CloudEnrollRequest = z.infer<typeof CloudEnrollRequest>

/** What the join payload needs of a minted code. */
export interface CloudEnrollment {
  readonly machineId: MachineId
  readonly name: string
  readonly pairCode: string
}

/**
 * Mint the code that enrolls the pending machine of `runtimeRef` with `publicKey`. Undefined when
 * there is no such machine to enroll. The rows are read and the code saved in one transaction, so
 * a delete or an enrollment that commits first is seen.
 */
export async function mintCloudEnrollment(
  store: SessionStore,
  pairing: PairingCodes,
  request: Pick<CloudEnrollRequest, 'runtimeRef' | 'machinePublicKey'>,
): Promise<CloudEnrollment | undefined> {
  if (parseWirePublicKey(request.machinePublicKey) === undefined) return undefined
  const prepared = await pairing.prepareMint()
  return await store.transact(async () => {
    const row = await store.cloudMachines.byRuntimeRef(request.runtimeRef)
    if (row === undefined || row.powerDesired === 'deleted') return undefined
    const { machineId } = row
    if (!(await store.machines.awaitsEnrollment(machineId))) return undefined
    const machine = await store.machines.getMachine(machineId)
    const owner = await store.machines.custodian(machineId)
    if (machine === undefined || owner === null) return undefined
    const ownerAuthzGeneration = await store.users.authzGenerationOf(owner)
    if (ownerAuthzGeneration === undefined || (await store.users.get(owner)) === undefined)
      return undefined
    await store.machinePairingCodes.removeEnrollmentCodes(machineId)
    const pairCode = await pairing.mintPrepared(prepared, {
      ownerUserId: owner,
      ownerAuthzGeneration,
      podiumManaged: true,
      enrollMachineId: machineId,
      enrollPublicKey: request.machinePublicKey,
    })
    return { machineId, name: machine.name, pairCode }
  })
}

export interface CloudEnrollDeps {
  readonly tokens: readonly string[]
  /** Whether the workspace is open; a suspended or deleted one enrolls nothing. */
  admitted(id: WorkspaceId): Promise<boolean>
  /** Run `body` with the workspace held, or answer undefined when this server pairs no machine. */
  withPairing<T>(
    id: WorkspaceId,
    body: (store: SessionStore, pairing: PairingCodes) => Promise<T>,
  ): Promise<T | undefined>
  /** The address a machine dials; undefined while none is set. */
  publicUrl(): string | undefined
  /** Whether a join names its workspace: hosted, where one address serves many. */
  readonly namesWorkspace: boolean
  /** The daemon release this server serves, with its installer; absent where it serves none. */
  readonly daemon?: { readonly version: string; readonly installerUrl: string }
}

export function registerCloudEnrollRoute(app: Hono, deps: CloudEnrollDeps): void {
  app.post(CLOUD_ENROLL_PATH, async (c) => {
    c.header('cache-control', 'no-store')
    if (!hasCallbackToken(c.req.raw, deps.tokens)) return c.json({}, 404)
    const parsed = CloudEnrollRequest.safeParse(await c.req.json().catch(() => undefined))
    if (!parsed.success) return c.json({}, 404)
    const publicUrl = deps.publicUrl()
    if (publicUrl === undefined) {
      log.error('a cloud machine cannot enroll: this server has no public address')
      return c.json({ error: 'unavailable' }, 503)
    }
    const id = asWorkspaceId(parsed.data.workspaceId)
    if (!(await deps.admitted(id))) return c.json({}, 404)
    let enrollment: CloudEnrollment | undefined
    try {
      enrollment = await deps.withPairing(
        id,
        async (store, pairing) => await mintCloudEnrollment(store, pairing, parsed.data),
      )
    } catch (error) {
      if (error instanceof TRPCError && error.code === 'TOO_MANY_REQUESTS') return c.json({}, 429)
      throw error
    }
    if (enrollment === undefined) return c.json({}, 404)
    log.info('cloud machine enrollment issued', {
      workspaceId: id,
      machineId: enrollment.machineId,
    })
    return c.json({
      join: encodeJoin({
        v: 1,
        serverUrl: wssFrom(publicUrl),
        pairCode: enrollment.pairCode,
        ...(deps.namesWorkspace ? { workspaceId: id } : {}),
        podiumManaged: true,
        name: enrollment.name,
        machineId: enrollment.machineId,
      }),
      ...(deps.daemon === undefined ? {} : { daemon: deps.daemon }),
    })
  })
}
