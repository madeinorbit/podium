import {
  harnessPortableCredential,
  harnessSupportsCredentialPropagation,
} from '@podium/harness/metadata'
import { createLogger, describeError } from '@podium/logger'
import type { AgentKind, HarnessAgent, MachineId, UserId } from '@podium/model'
import type { PortableCredentialBundle } from '@podium/protocol'
import { buildLoginCatalog, catalogEntriesForHarness } from '../../login-catalog'
import type { SessionStore } from '../../store'
import { scheduleJob } from '../jobs/schedule'
import { LOGIN_COPY, loginCopyKey, recordTransfer } from './login-copy-refs'
import { heldLogin, wantSandboxLogin } from './sandbox-login'

const log = createLogger('server:machines')

/**
 * Static approximation of "may propagate". The RUNTIME guard
 * (`harnessSupportsCredentialPropagation`, read off the adapter registry)
 * decides — a harness whose credentials section declares no propagatable file
 * can never pass it, so the wider static member is unreachable, not
 * propagatable. Written as an `Extract` over the portable bundle kinds so this
 * module never names a harness of its own.
 */
type PropagatableHarness = Extract<PortableCredentialBundle['kind'], HarnessAgent>

export interface LoginPropagationTrigger {
  targetMachineId: MachineId
  agentKind: AgentKind
  /** The server principal that owns the target machine/session. */
  principalUserId?: UserId
  /** Copy without an observed logout: enrollment, a fresh tick, harness-error retry. */
  force?: boolean
  /** Refresh the same account already there (a harness-error retry). */
  refresh?: boolean
  /** Copy only this ticked login (the one just ticked). */
  fingerprint?: string
}

export type LoginPropagationResult =
  /** A copy job is scheduled: the background worker copies the login (`login-copy-job.ts`). */
  | { status: 'scheduled'; donorMachineId: MachineId; fingerprint: string }
  /** The target holds a different login, which stays; nothing was copied. */
  | { status: 'preserved'; reason: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string }

interface LoginPropagationDeps {
  /** The workspace's store: stored facts, and the job table the copy is scheduled in. */
  store: SessionStore
  /** This process's own live link to a machine, if it holds one (the `machine` role). */
  linked?: (machineId: MachineId) => boolean
  now?: () => number
}

/**
 * WHICH LOGIN COPIES ARE WANTED (POD-6301; POD-8027). A trigger (a machine paired, a session
 * starts on a harness, a login was ticked) asks here; this decides from stored facts only and
 * schedules one job row per wanted copy (`machines.login-copy`, one row per login and target
 * machine). The copy itself, and every byte of the login file, is the background worker's
 * (`login-copy-job.ts`): no request and no process here ever holds a login file, and nothing here
 * keeps state in memory. The row's attempt count is the only retry count.
 *
 * WHAT IS COPIED, AND WHERE (POD-6301; design §2.5, D11; September addendum §4-5). Only a login
 * its owner ticked ("use this connection on all machines I hold custody of, now and in future"),
 * only between machines in that owner's custody, and only as that one account:
 *
 * - The target's custodian is the owner. Another member's machine, or one the owner only holds
 *   `use` on, never receives a copy.
 * - A target that keeps its own logins (`podiumManaged === false`) never receives a copy, even
 *   when its custodian ticked the donor login.
 * - The job reads custody and the owner's choice again before export and before install; the
 *   donor exports only that account by fingerprint, and the target keeps any login of a different
 *   or unknown identity, which is then recorded as `preserved`.
 * - Several ticked logins that fit one harness are not chosen between.
 * - A machine is online when a server process holds its link: this process (`linked`) or the one
 *   its `machine_links` row names. Whether the link may carry a login file, and whether the daemon
 *   keeps a different login in place, is judged by the link holder when the job asks
 *   (`login-queries.ts`), not here: no process but the link holder can judge it.
 */
export class LoginPropagationService {
  private readonly now: () => number

  constructor(private readonly deps: LoginPropagationDeps) {
    this.now = deps.now ?? Date.now
  }

  /** Fire-and-forget trigger used by spawn, harness failure and enrollment. */
  async trigger(input: LoginPropagationTrigger): Promise<void> {
    void this.schedule(input)
      .then((result) => {
        if (result.status === 'failed')
          log.warn('login propagation refused', {
            reason: result.reason,
            targetMachineId: input.targetMachineId,
            agentKind: input.agentKind,
          })
      })
      .catch((error: unknown) => {
        log.warn('login propagation failed', {
          err: error,
          targetMachineId: input.targetMachineId,
          agentKind: input.agentKind,
        })
      })
  }

  /** Decide the wanted copy for `input` and schedule it. The settled decision. */
  async schedule(input: LoginPropagationTrigger): Promise<LoginPropagationResult> {
    try {
      return await this.decide(input)
    } catch (error: unknown) {
      return { status: 'failed', reason: describeError(error) }
    }
  }

  /** Is a server process holding this machine's link? */
  private async online(machineId: MachineId): Promise<boolean> {
    if (this.deps.linked?.(machineId)) return true
    return (await this.deps.store.machineLinks.of(machineId)) !== undefined
  }

  private async decide(input: LoginPropagationTrigger): Promise<LoginPropagationResult> {
    const harness = harnessSupportsCredentialPropagation(input.agentKind)
      ? (input.agentKind as PropagatableHarness)
      : undefined
    if (!harness) return { status: 'skipped', reason: 'harness does not support propagation' }
    if (!harnessPortableCredential(harness)) {
      return { status: 'skipped', reason: 'harness has no portable credential declaration' }
    }
    const store = this.deps.store
    const targetId = input.targetMachineId
    const target = await store.machines.getMachine(targetId)
    const ownerUserId = (await store.machines.custodian(targetId)) ?? undefined
    if (!target || target.revokedAt || !ownerUserId) {
      return { status: 'skipped', reason: 'target has no owner' }
    }
    if (target.podiumManaged === false) {
      return { status: 'skipped', reason: 'target keeps its own logins' }
    }
    // A CLOUD SANDBOX NEVER GETS A WHOLE LOGIN (POD-9336): its sessions bring what they need, as a
    // copy without the refresh token (`sandbox-login.ts`). A retry looks at that copy again.
    if (await store.cloudMachines.get(targetId)) {
      const held = input.refresh ? await heldLogin(store, targetId, input.agentKind) : undefined
      if (held) await wantSandboxLogin(store, held)
      return { status: 'skipped', reason: 'a sandbox gets a login when a session needs it' }
    }
    if (input.principalUserId && input.principalUserId !== ownerUserId) {
      return { status: 'skipped', reason: 'target owner does not match principal' }
    }
    if (!(await this.online(targetId))) return { status: 'skipped', reason: 'target is offline' }

    // THE OWNER'S TICKED LOGINS for this harness. Nothing ticked, nothing copied.
    const ticked = (await store.nativeLogins.optInsFor(ownerUserId)).filter(
      (choice) =>
        choice.enabled &&
        choice.harness === harness &&
        (input.fingerprint === undefined || choice.fingerprint === input.fingerprint),
    )
    if (ticked.length === 0) {
      return { status: 'skipped', reason: 'no login is ticked for use on all your machines' }
    }

    // WHAT THE TARGET HOLDS NOW. A login of another or unknown identity stays.
    const targetLogin = target.inventory?.agents.find((agent) => agent.kind === harness)?.login
    let wanted = ticked
    if (targetLogin?.state === 'in') {
      const targetFingerprint = targetLogin.identity?.fingerprint
      const same = ticked.filter((choice) => choice.fingerprint === targetFingerprint)
      if (same.length === 0) {
        for (const choice of ticked) {
          await recordTransfer(store, ownerUserId, choice, targetId, 'preserved', this.now)
        }
        return {
          status: 'preserved',
          reason: targetFingerprint
            ? 'the target is signed in to a different account, which was kept'
            : 'the target is signed in to an account Podium cannot identify, which was kept',
        }
      }
      // The same account is already there: reuse it, or refresh it on a retry.
      if (!input.refresh) {
        return { status: 'skipped', reason: 'the same account is already installed' }
      }
      wanted = same
    } else if (!input.force && targetLogin?.state !== 'out') {
      return { status: 'skipped', reason: 'target is not observed logged out' }
    }

    // DONORS: the owner's other custody machines, online, holding a ticked login.
    const custody = await store.machines.custodyMachineIds(ownerUserId)
    if (!custody.includes(targetId)) return { status: 'skipped', reason: 'target owner changed' }
    // A sandbox holds a copy, never a login to copy from (POD-9336).
    const sandboxes = new Set(
      (await store.cloudMachines.ofMachines(custody)).map((row) => row.machineId),
    )
    const donorIds = new Set<MachineId>()
    for (const id of custody) {
      if (id !== targetId && !sandboxes.has(id) && (await this.online(id))) donorIds.add(id)
    }
    const catalog = buildLoginCatalog([
      ...(await store.machines.getMachines([...donorIds])).values(),
    ])
    const entries = catalogEntriesForHarness(catalog, harness)
    const fits: { choice: (typeof wanted)[number]; donor: MachineId }[] = []
    for (const choice of wanted) {
      const donor = entries
        .find((entry) => entry.fingerprint === choice.fingerprint)
        ?.machines.find(
          (machine) => machine.harness === harness && donorIds.has(machine.machineId),
        )?.machineId
      if (donor) fits.push({ choice, donor })
    }
    const [fit, ...more] = fits
    if (!fit) return { status: 'failed', reason: 'no online donor login found' }
    if (more.length > 0) {
      return {
        status: 'skipped',
        reason: 'several ticked logins fit this machine; Podium does not choose between accounts',
      }
    }
    const payload = {
      ownerUserId,
      harness,
      fingerprint: fit.choice.fingerprint,
      donorMachineId: fit.donor,
      targetMachineId: targetId,
      ...(input.refresh ? { refresh: true } : {}),
    }
    await scheduleJob(store.database, LOGIN_COPY, {
      workspaceId: store.workspaceId,
      key: loginCopyKey(payload),
      payload,
    })
    return { status: 'scheduled', donorMachineId: fit.donor, fingerprint: fit.choice.fingerprint }
  }
}
