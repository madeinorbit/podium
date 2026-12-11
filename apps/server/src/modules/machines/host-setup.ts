/**
 * THE REQUEST HALF OF A HOST MACHINE'S SETUP (POD-8187): `setup.complete` and `setup.connect`
 * enroll this server's own machine and give it to the person who set it up. Rows, the setup
 * enrollment record and the parent supervisor's control channel: no daemon link and no
 * session object, so an api process serves it (it was `MachinesService.completeHostSetup`).
 */
import type { UserId } from '@podium/model'
import { stateDir } from '@podium/runtime/config'
import { loadSupervisorState } from '@podium/runtime/machine-supervisor'
import { requestParentEnrollment } from '@podium/runtime/parent-control'
import { TRPCError } from '@trpc/server'
import type { HostMachine } from '../../host-machine'
import type { MemberCredentials } from '../../identity/member-credentials'
import { enrollSetupMachine, readSetupEnrollment } from '../../setup-enrollment'
import type { SessionStore } from '../../store'
import { grantHostMachineIfUnowned } from './host-grant'

export interface HostSetupDeps {
  readonly store: SessionStore
  /** The server's own install, or null when it has no machine. */
  readonly hostMachine: HostMachine
  /** The installation's id: a setup enrollment names it. */
  readonly installationId: () => Promise<string | undefined>
  /** A member's password, through their account (POD-6746). Absent: setup with a password refuses. */
  readonly memberCredentials?: MemberCredentials
}

export class HostSetup {
  constructor(private readonly deps: HostSetupDeps) {}

  /** The password setup chose, written to the actor's account inside setup's transaction. */
  private async setupPassword(actor: UserId, passwordHash: string): Promise<void> {
    if (!this.deps.memberCredentials) throw new Error('setup cannot set a password: no identity')
    await this.deps.memberCredentials.setPasswordHash(actor, passwordHash)
  }

  /** The password and host enrollment are one setup transition; parent effects stay outside it. */
  async completeHostSetup(
    actor: UserId,
    agentExecution: boolean,
    passwordHash?: string,
  ): Promise<void> {
    const host = this.deps.hostMachine
    if (!host)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Host machine enrollment is unavailable on this server.',
      })
    const installationId = await this.deps.installationId()
    const supervisor = loadSupervisorState(stateDir())
    const pending = supervisor.setupEnrollment
    const committed =
      pending && installationId
        ? await readSetupEnrollment(this.deps.store, installationId, pending)
        : undefined
    if (committed && !supervisor.enrolledPublicKey) {
      await requestParentEnrollment({
        action: 'confirm',
        agentExecution: committed.agentExecution,
        setupRequestId: committed.requestId,
        publicKey: committed.publicKey,
        installationId: committed.installationId,
      })
    }
    const existing = await this.deps.store.machines.getMachine(host.id)
    // Reconfiguring an enrolled server never replaces its credential or personal grantee.
    if (existing) {
      if (existing.revokedAt)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'host machine is revoked; explicit replacement enrollment required',
        })
      await this.deps.store.transact(async () => {
        if (passwordHash) await this.setupPassword(actor, passwordHash)
        await this.grantHostMachineIfUnowned(actor)
      })
      return
    }
    if (!installationId) throw new Error('setup enrollment requires installation identity')
    const request = await requestParentEnrollment({ action: 'prepare', agentExecution })
    if (request.machineId !== host.id) throw new Error('parent setup machine identity mismatch')
    const receipt = await this.deps.store.transact(async () => {
      if (passwordHash) await this.setupPassword(actor, passwordHash)
      return enrollSetupMachine(this.deps.store, installationId, request, actor)
    })
    await requestParentEnrollment({
      action: 'confirm',
      agentExecution,
      setupRequestId: receipt.requestId,
      publicKey: receipt.publicKey,
      installationId: receipt.installationId,
    })
  }

  async grantHostMachineIfUnowned(ownerUserId: UserId): Promise<boolean> {
    return await grantHostMachineIfUnowned(this.deps.store, this.deps.hostMachine, ownerUserId)
  }
}
