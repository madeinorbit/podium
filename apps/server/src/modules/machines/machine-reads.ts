/**
 * WHAT A REQUEST READS OF THE FLEET'S MACHINES (POD-8162): the listing, the placement of a start
 * and the ownership rows, over one PRESENCE SNAPSHOT taken per call.
 *
 * Two processes answer these. The machine process (`MachinesService`) holds the daemon links and
 * answers from them, its supervisor and update planes, the presence grace and the readiness the
 * daemon reported. Every other process (`MachineRows`) answers from rows: a daemon link is the
 * machine's `machine_links` row (POD-8030), the planes are the availability the link holder saved
 * on the machine row, and the update target is the one saved for the fleet
 * (`machines.recordContext`). The code that turns a snapshot into an answer is this one class, so
 * the two cannot drift.
 */
import {
  bundledDescriptorFor,
  gateHarnessVersion,
  HARNESS_VERSION_POLICIES,
  harnessInstallBlock,
} from '@podium/harness/browser'
import {
  type AgentKind,
  agentCapabilityRejection,
  agentCapabilityRejectionForSelection,
  agentLoginCondition,
  agentProbeTimeoutDescription,
  asMachineId,
  type DaemonReadiness,
  HOST_REPOS,
  isMachinePathWithinRoot,
  type MachineId,
  type MachineRejection,
  type MachineRequirement,
  type MachineServiceAssignment,
  type MachineWire,
  machineRejection,
  machineRejectionMessage,
  resolveMachineChannel,
  structuralEligibility,
  type UpdateChannel,
} from '@podium/model'
import { HarnessDescriptorWire, SERVER_MOVE_CAPABILITY, wireSchemaDigest } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { HostMachine } from '../../host-machine'
import type { MachineRecord, SessionStore } from '../../store'
import { repoHostRefusal } from './repo-host'
import type {
  MachineCapabilityFacts,
  MachineFactsSnapshot,
  MachineListing,
  MachineOwnedResolver,
  MachineUseResolver,
} from './service'
import { deriveVersionState } from './version-state'

/** The fleet's presence as one call reads it. */
export interface MachinePresence {
  /** A daemon link to the machine: this process's own, or the machine's `machine_links` row. */
  daemon(machineId: MachineId): boolean
  /** The machines with a daemon link, as {@link daemon} answers. */
  linkedIds(): MachineId[]
  /** Any plane of the machine is attached (daemon, supervisor, update participant, grace). */
  online(machine: MachineRecord): boolean
  /** Its supervisor is attached. */
  supervisor(machine: MachineRecord): boolean
  /** Which planes are attached, as the listing reports them. */
  availability(machine: MachineRecord): MachineCapabilityFacts['availability']
  /** The readiness the daemon reported over its link; undefined when none is held. */
  readiness(machineId: MachineId): DaemonReadiness | undefined
}

/** What the update authority publishes for one channel. */
export type ChannelTarget = (channel: UpdateChannel) => {
  version?: string
  unavailableReason?: string
}

export interface MachineReadDeps {
  readonly store: SessionStore
  /** The server's own install, or null when it has no machine. */
  readonly hostMachine: HostMachine
  /** The fleet default update channel, read per call (POD-1882) from the settings row. */
  readonly fleetUpdateChannel?: () => UpdateChannel | Promise<UpdateChannel>
}

export function deriveServerMoveEligibility(input: {
  currentServer: boolean
  online: boolean
  reportedWireSchemaDigest: string | null
  deliveryCaps: readonly string[]
}): NonNullable<MachineWire['serverMoveEligibility']> {
  if (input.currentServer) return { eligible: false, reason: 'current-server' }
  if (!input.online) return { eligible: false, reason: 'offline' }
  if (
    input.reportedWireSchemaDigest !== wireSchemaDigest() ||
    !input.deliveryCaps.includes(SERVER_MOVE_CAPABILITY)
  ) {
    return { eligible: false, reason: 'unsupported' }
  }
  return { eligible: true }
}

export class MachineHomeUnavailableError extends TRPCError {
  constructor(
    readonly machineId: MachineId,
    readonly machineName: string,
    readonly reason: 'offline' | 'home-unreported',
  ) {
    super({
      code: 'PRECONDITION_FAILED',
      message:
        reason === 'offline'
          ? `machine '${machineName}' is offline — reconnect it and retry`
          : `home directory is unknown — update the daemon on '${machineName}' and retry`,
    })
    this.name = 'MachineHomeUnavailableError'
  }
}

export function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

export abstract class MachineReads {
  constructor(protected readonly deps: MachineReadDeps) {}

  // ---- WHO IS CONNECTED: `machine_links` (POD-8030), the same answer in every process ----

  /** The machines whose daemon link some process holds: one read of `machine_links`. */
  async connectedIds(): Promise<MachineId[]> {
    return await this.deps.store.machineLinks.machineIds()
  }

  /** {@link connectedIds} as a set, for a pass over many sessions or machines. */
  async connectedSet(): Promise<ReadonlySet<MachineId>> {
    return new Set(await this.connectedIds())
  }

  /** Whether some process holds the machine's daemon link: one read by the primary key. */
  async connected(machineId: MachineId): Promise<boolean> {
    return (await this.deps.store.machineLinks.of(machineId)) !== undefined
  }

  /** The presence of every machine, read once for one call. */
  protected abstract presenceNow(): Promise<MachinePresence>

  /** The published update target per channel, read once for one listing. */
  protected abstract channelTargets(): Promise<ChannelTarget>

  protected async machineRecords(): Promise<MachineRecord[]> {
    return await this.deps.store.machines.listMachines()
  }

  /** Server intent returned to the parent after every supervisor attach. */
  async serviceAssignment(machineId: MachineId): Promise<MachineServiceAssignment> {
    return (
      (await this.deps.store.machines.getMachine(machineId))?.serviceAssignment ?? {
        server: false,
        agentExecution: false,
      }
    )
  }

  /** Display name for a machineId (the machines table); falls back to the id. */
  async machineName(id: string): Promise<string> {
    return (await this.deps.store.machines.getMachine(id))?.name ?? id
  }

  /** A folderless launch needs a home reported by this live daemon connection. */
  async machineHome(machineId: MachineId): Promise<string> {
    const machine = await this.deps.store.machines.getMachine(machineId)
    const name = machine?.name ?? machineId
    if (!(await this.presenceNow()).daemon(machineId)) {
      throw new MachineHomeUnavailableError(machineId, name, 'offline')
    }
    const home = machine?.inventory?.homePath
    if (!home) throw new MachineHomeUnavailableError(machineId, name, 'home-unreported')
    return home
  }

  /** {@link machineName} for many machines in one query; every asked id gets an entry. */
  async machineNames(ids: readonly string[]): Promise<Map<string, string>> {
    const rows = await this.deps.store.machines.getMachines(ids)
    return new Map(ids.map((id) => [id, rows.get(id)?.name ?? id]))
  }

  /** Refuse rather than invent a target when no assigned daemon is attached. */
  async defaultMachine(): Promise<MachineId> {
    const presence = await this.presenceNow()
    const target = (await this.machineRecords()).find(
      (m) =>
        !m.revokedAt &&
        m.sandbox !== true &&
        m.serviceAssignment.agentExecution &&
        presence.daemon(m.id),
    )
    if (!target)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'no assigned and available daemon',
      })
    return target.id
  }

  /** Resolve an explicit online machine or an assigned and available daemon by repo affinity. */
  async resolveMachine(requested: string | undefined, cwd: string): Promise<MachineId> {
    if (
      requested &&
      (await this.presenceNow()).daemon(asMachineId(requested)) &&
      (await this.serviceAssignment(asMachineId(requested))).agentExecution
    )
      return asMachineId(requested)
    return await this.pickMachineForRepo(undefined, cwd)
  }

  /** Resolve the selected machine and check its harness/login capability before creating a session. */
  async resolveMachineForAgent(
    requested: string | undefined,
    cwd: string,
    agentKind: AgentKind,
    use?: MachineUseResolver,
  ): Promise<MachineId> {
    if (requested) {
      const requestedMachineId = asMachineId(requested)
      await this.requireAgentPlacement(requestedMachineId, agentKind, use)
      return requestedMachineId
    }

    const legacy = await this.resolveMachine(undefined, cwd)
    // IMPLICIT placement is a surface too: readiness §3.1.4 M5 says the spawn
    // path must not OFFER a machine the principal cannot use, and an implicit
    // pick offers one without asking. Decorated rows make the existing
    // capability predicate refuse them for us, in the same branch as offline.
    // A sandbox serves the tasks it was made for or was named by: never an implicit pick.
    const machines = (await this.listMachines(use)).filter((machine) => machine.sandbox !== true)
    const selected = machines.find((machine) => machine.id === legacy)
    if (selected && agentCapabilityRejectionForSelection(selected, agentKind) === undefined)
      return legacy

    // Prefer another capable ONLINE machine that actually owns this cwd. This
    // keeps implicit routing useful without ever launching against a foreign path.
    // Repo ownership may disappear; keep these reads local to this placement,
    // never reuse a positive on a later request. Missing rows cannot match.
    const reposByMachine = await this.reposByMachine()
    const presence = await this.presenceNow()
    const byRepo = machines.find(
      (machine) =>
        presence.daemon(machine.id) &&
        agentCapabilityRejectionForSelection(machine, agentKind) === undefined &&
        reposByMachine.get(machine.id)?.some((repo) => isMachinePathWithinRoot(repo.path, cwd)) ===
          true,
    )
    if (byRepo) return byRepo.id

    // During old/single-machine boot no inventory may have arrived yet; preserve
    // the existing queue-and-attach behavior. Once ANY online daemon reports an
    // inventory, lack of the requested harness is authoritative and actionable.
    if (!machines.some((machine) => machine.online && machine.inventory !== undefined)) {
      const probing = machines.find(
        (machine) =>
          machine.serviceAssignment?.agentExecution === true &&
          machine.availability?.daemon === true &&
          machine.use !== 'denied',
      )
      if (probing) return probing.id
    }
    const available = machines.find(
      (machine) => agentCapabilityRejectionForSelection(machine, agentKind) === undefined,
    )
    if (available) return available.id
    await this.requireAgentPlacement(legacy, agentKind, use)
    return legacy
  }

  /**
   * WHETHER A START MAY BE PLACED ON THE MACHINE, FROM ROWS ONLY (POD-8068). A start is accepted
   * for a machine that is offline, reconnecting or still probing: its run waits for the machine,
   * and the daemon answers when it cannot host the agent (the run fails with its reason). The
   * refusals left are the rows' own: an unknown machine, one the person may not use, one with no
   * daemon assigned, agents turned off by policy, and a harness the saved inventory lacks.
   */
  async requireAgentPlacement(
    machineId: MachineId,
    agentKind: AgentKind,
    use?: MachineUseResolver,
  ): Promise<void> {
    const machine = (await this.listMachines(use)).find((candidate) => candidate.id === machineId)
    if (!machine)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${machineId}'` })
    switch (agentCapabilityRejection(machine, agentKind)) {
      case 'offline':
      case 'reconnecting':
      case 'inventory-unavailable':
      case 'harness-probe-timed-out':
      case 'agents-unavailable':
        return
      default:
        await this.requireAgent(machineId, agentKind, use)
    }
  }

  /** Throw a human-readable reason when a machine cannot run an agent. */
  async requireAgent(
    machineId: MachineId,
    agentKind: AgentKind,
    use?: MachineUseResolver,
  ): Promise<void> {
    const machine = (await this.listMachines(use)).find((candidate) => candidate.id === machineId)
    if (!machine)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${machineId}'` })
    const rejection = agentCapabilityRejection(machine, agentKind)
    // Exhaustive rather than a chain of ifs: a rejection reason nobody handled
    // used to fall through and THROW NOTHING, i.e. a new refusal would fail OPEN
    // and route work to a machine that just refused it. The `never` arm makes
    // adding a reason a compile error at this gate.
    switch (rejection) {
      case undefined:
        return
      case 'unauthorized':
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: `you do not have access to run agents on machine '${machine.name}'`,
        })
      case 'no-daemon':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: machineRejectionMessage(machine.name, 'no-daemon', `run ${agentKind}`),
        })
      case 'offline':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `machine '${machine.name}' is offline`,
        })
      case 'reconnecting':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: machineRejectionMessage(machine.name, 'reconnecting', `run ${agentKind}`),
        })
      case 'inventory-unavailable':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `machine '${machine.name}' is still probing whether ${agentKind} is installed; wait for the probe or run \`podium machine reprobe ${machine.name}\``,
        })
      case 'harness-probe-timed-out':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `could not determine whether ${agentKind} is installed on machine '${machine.name}' (probe ${agentProbeTimeoutDescription(machine, agentKind)}); retry`,
        })
      case 'agents-disabled':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: machineRejectionMessage(machine.name, 'agents-disabled', `run ${agentKind}`),
        })
      case 'agents-unavailable':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: machineRejectionMessage(machine.name, 'agents-unavailable', `run ${agentKind}`),
        })
      case 'harness-missing': {
        const label =
          (await this.savedHarnessDescriptors(machineId))?.find(
            (descriptor) => descriptor.kind === agentKind,
          )?.label ??
          bundledDescriptorFor(agentKind)?.label ??
          agentKind
        const harness = machine.inventory?.agents.find((agent) => agent.kind === agentKind)
        const installBlock = harnessInstallBlock(agentKind, harness?.management, machine.inventory)
        const blockers = [
          ...(installBlock
            ? [
                installBlock.reason,
                installBlock.fix,
                ...(installBlock.install ? [installBlock.install.value] : []),
              ]
            : []),
          ...(harness?.missingPrerequisites?.map((prerequisite) => prerequisite.message) ?? []),
        ]
        const guidance =
          blockers.length > 0
            ? `${installBlock ? '' : "Podium can't install it here. "}${blockers.join(' ')}`
            : `Install it from Set up agents… in any harness menu, or in Settings › Machines › ${machine.name}.`
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `${label} isn't installed on machine '${machine.name}'. ${guidance}`,
        })
      }
      default: {
        const exhaustive: never = rejection
        throw new Error(`machine '${machine.name}' cannot run ${agentKind}: ${String(exhaustive)}`)
      }
    }
  }

  /**
   * THE ENFORCEMENT SEAM (POD-2700 §2.5): refuse an action on a machine that
   * cannot perform it, at the ACTION, not only in the picker that offered it.
   *
   * A filtered dropdown is the ergonomic half. This is the safety half — the
   * only one that also covers a stale tab, a CLI call, a raw tRPC request and
   * the next surface somebody adds without reading this file. It answers with
   * the SAME predicate the picker used (`machineRejection` in `@podium/model`)
   * and the same sentence (`machineRejectionMessage`), so a refusal a user sees
   * server-side matches the reason the UI would have given.
   *
   * FAILS CLOSED on an unknown machine, exactly as {@link requireAgent} does:
   * being unable to evaluate a machine is not permission to use it.
   *
   * `action` is the verb phrase for the refusal — "host repositories".
   */
  async requireCapability(
    machineId: MachineId,
    requirement: MachineRequirement,
    action: string,
    use?: MachineUseResolver,
  ): Promise<void> {
    const machine = (await this.listMachines(use)).find((candidate) => candidate.id === machineId)
    if (!machine)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${machineId}'` })
    const rejection = machineRejection(machine, requirement)
    if (rejection === undefined) return
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: machineRejectionMessage(machine.name, rejection, action),
    })
  }

  /** The verdict {@link requireCapability} would throw on, without throwing —
   *  for callers that report rather than refuse (fleet panels, `machine show`). */
  async capabilityRejection(
    machineId: MachineId,
    requirement: MachineRequirement,
    use?: MachineUseResolver,
  ): Promise<MachineRejection | undefined> {
    const machine = (await this.listMachines(use)).find((candidate) => candidate.id === machineId)
    if (!machine) return 'no-daemon'
    return machineRejection(machine, requirement)
  }

  /**
   * Refuse to REGISTER a repository onto a machine that can never hold one
   * (POD-2700) — the guard behind `repos.add` / `repos.addMany` / scan / clone.
   *
   * Distinct from {@link requireMachineForRepo} below, and the gap between them
   * is the reported bug: that one guards operations on a repo the machine
   * ALREADY has, so nothing guarded putting a repo there in the first place, and
   * the repo screen happily offered the server-only coordinator.
   */
  async requireRepoHost(machineId: MachineId, use?: MachineUseResolver): Promise<void> {
    await this.requireCapability(machineId, HOST_REPOS, 'host repositories', use)
  }

  /**
   * The DURABLE half of {@link requireRepoHost}, for the one act that does not
   * touch the daemon: writing the `repos` row.
   *
   * Registering a path is a server-local database write, so refusing it because
   * the machine happens to be asleep would break legitimate flows (a CLI
   * registering a repo on a laptop that is closed, and every test that adds a
   * repo without attaching a socket) for no safety gained. What must NEVER
   * succeed is registering a repo onto a machine that can never hold one — the
   * reported bug — and that is exactly the structural axis, which is what this
   * checks. Everything that then ACTS on the repo still goes through the live
   * check in {@link requireMachineForRepo}.
   */
  async requireRepoHostStructure(machineId: MachineId, repoPath?: string): Promise<void> {
    // The saved row alone, through the one check a machine command's end uses too (POD-8177).
    const machine = await this.deps.store.machines.getMachine(machineId)
    if (!machine)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${machineId}'` })
    const refusal = repoHostRefusal(machine, repoPath)
    if (refusal !== undefined)
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: refusal })
  }

  /**
   * Guard an explicit machine pin BEFORE any work is routed to it. Without this,
   * an offline machine silently queues the request until the 35s daemonRequest
   * timeout ("no daemon answered…") — and the queued op may still run when the
   * machine reconnects; a machine without the repo fails later with raw git-speak.
   * Throwing here gives the caller an actionable message instead.
   */
  async requireMachineForRepo(machineId: MachineId, repoPath: string): Promise<void> {
    const name = await this.machineName(machineId)
    // STRUCTURAL FIRST (POD-2700 §1.4). A machine that runs no daemon is not
    // "offline": telling its user to bring the daemon online is advice that can
    // never be taken, and following it is what left the operator stuck. The
    // ordering — unauthorized, then structural, then live — is the canonical one
    // and it lives in the shared predicate; here it is spelled out because this
    // function predates the seam and guards the hottest path.
    const machine = (await this.listMachines()).find((candidate) => candidate.id === machineId)
    if (machine && structuralEligibility(machine, HOST_REPOS) === 'no-daemon') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: machineRejectionMessage(name, 'no-daemon', 'host repositories'),
      })
    }
    if (!(await this.presenceNow()).daemon(machineId)) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: `machine '${name}' is offline — bring its daemon online or clear the issue's machine pin`,
      })
    }
    const hasRepo = (await this.deps.store.repos.listRepos(machineId)).some((r) =>
      isMachinePathWithinRoot(r.path, repoPath),
    )
    if (!hasRepo) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `machine '${name}' has no repo registered at ${repoPath} — clone/register the repo on that machine or clear the issue's machine pin`,
      })
    }
  }

  /** Every machine's registered roots, from ONE registry read (not one per machine). */
  private async reposByMachine(): Promise<Map<MachineId, { path: string }[]>> {
    const byMachine = new Map<MachineId, { path: string }[]>()
    for (const repo of await this.deps.store.repos.listRepos()) {
      const roots = byMachine.get(repo.machineId)
      if (roots) roots.push(repo)
      else byMachine.set(repo.machineId, [repo])
    }
    return byMachine
  }

  /** Pick an online machine reporting the repo, or refuse through defaultMachine. */
  async pickMachineForRepo(_originUrl: string | undefined, cwd: string): Promise<MachineId> {
    const presence = await this.presenceNow()
    const sandboxes = new Set(
      (await this.machineRecords()).filter((m) => m.sandbox === true).map((m) => m.id),
    )
    const online = presence.linkedIds().filter((id) => !sandboxes.has(id))
    // A removed repo would make a retained positive unsafe. Resolve per pick;
    // absent repos and machines that disconnected during the read do not match.
    const reposByMachine = await this.reposByMachine()
    const byRepo = online.find(
      (id) =>
        presence.daemon(id) &&
        reposByMachine.get(id)?.some((repo) => isMachinePathWithinRoot(repo.path, cwd)) === true,
    )
    return byRepo ?? (await this.defaultMachine())
  }

  /**
   * All known machines with live online status (a daemon socket is attached).
   *
   * `use` is the CALLING PRINCIPAL's execute decision (ADR 3 Amendment 1 D18 /
   * ADR 9 D6 M5). It is a parameter rather than service state because it is a
   * fact about the caller, not about the fleet: two principals looking at the
   * same machine must get two different answers in the same process.
   *
   * OMITTING IT MEANS NOT EVALUATED, exactly as `MachineUseDecision`'s home in
   * `@podium/model` documents — never "granted". Every consumer downstream
   * (`agentCapabilityRejection`, `machinesForAgent`, `handoffTargets`) already
   * reads the field and already denies FIRST when it says `'denied'`, so
   * supplying it here is what turns the whole placement surface on.
   */
  /**
   * The fleet default every unpinned machine follows (POD-1882). Injected so this
   * service never reads config directly and tests can state a fleet default.
   */
  async fleetChannel(): Promise<UpdateChannel> {
    return resolveMachineChannel(undefined, await this.deps.fleetUpdateChannel?.())
  }

  /**
   * The channel a machine WILL update from: its own pin, or the fleet default.
   * This is the answer every update path wants — nothing downstream should have
   * to remember that a missing pin means "ask the instance".
   */
  async updateChannel(machineId: MachineId): Promise<UpdateChannel | undefined> {
    const machine = await this.deps.store.machines.getMachine(machineId)
    if (!machine) return undefined
    return resolveMachineChannel(machine.updateChannelOverride, await this.fleetChannel())
  }

  /**
   * THE CAPABILITY FACTS of one machine record — exactly the fields the
   * availability predicates in `@podium/model` read, and nothing else.
   *
   * It exists so the wire listing and the single-machine questions below cannot
   * drift. `agentLoginCondition` used to answer by building the WHOLE listing
   * and discarding every row but one, which is how a per-session question came
   * to cost a fleet-wide projection. Answering it from the record directly is
   * only safe if it reads the SAME facts the listing would have shown it, and
   * "the same" has to be one piece of code rather than a resemblance.
   *
   * `use` is deliberately absent: none of these callers has resolved a
   * principal, and ABSENT means NOT EVALUATED — never granted. See
   * `SelectableMachine.use`.
   */
  protected capabilityFacts(m: MachineRecord, presence: MachinePresence): MachineCapabilityFacts {
    // A supervisor attached while the daemon is NOT speaks for the execution
    // plane, and what it last reported as available is not available now.
    const services =
      m.serviceReport &&
      presence.supervisor(m) &&
      m.serviceReport.agentExecution.state === 'available' &&
      !presence.daemon(m.id)
        ? {
            ...m.serviceReport,
            agentExecution: {
              ...m.serviceReport.agentExecution,
              state: 'stopped' as const,
              reason: 'agent execution plane is disconnected',
              observedAt: new Date().toISOString(),
            },
          }
        : m.serviceReport
    return {
      id: m.id,
      online: !m.revokedAt && presence.online(m),
      revokedAt: m.revokedAt,
      supersededBy: m.supersededBy,
      ...(m.sandbox ? { sandbox: true as const } : {}),
      ...(services ? { services } : {}),
      // POD-2700: the durable structural axis, `SEE`-visible beside `online`.
      // Omitted when the row has NOT been evaluated, which is how a reader
      // tells "we have not recorded this" from "[] — evaluated, runs nothing".
      components: m.components ?? [],
      serviceAssignment: m.serviceAssignment,
      availability: presence.availability(m),
      ...(presence.readiness(m.id) ? { daemonReadiness: presence.readiness(m.id)! } : {}),
      // The machine's own report, saved (POD-8005): the same answer online, offline and in
      // every server process.
      ...(m.inventory ? { inventory: m.inventory } : {}),
    }
  }

  async listMachines(
    use?: MachineUseResolver,
    owned?: MachineOwnedResolver,
  ): Promise<MachineListing[]> {
    // A SEQUENTIAL LOOP, NOT `.map`. The per-machine try/catch is the reason
    // this is a loop rather than one Promise.all up front: a machine whose
    // target cannot be resolved must degrade to `null` on its own row without
    // taking the rest of the fleet's listing with it.
    // ONE resolution for the whole call (POD-3840). This is a config read —
    // file, JSON parse, migration pass, schema validation, and a second read of
    // instance.json behind it — and asking per machine put it on the wire path
    // for every row of every listing. The answer cannot differ between two rows
    // of the same listing, so there was never a reason to ask twice.
    const fleetChannel = await this.fleetChannel()
    const presence = await this.presenceNow()
    const channelTarget = await this.channelTargets()
    const listings: MachineListing[] = []
    for (const m of await this.machineRecords()) {
      // COMPUTE THE CHANNEL, THEN DERIVE BOTH TARGET FACTS FROM IT (POD-3858).
      // The row reports the channel anyway, and the authority publishes its
      // target per channel, so asking it per machine only bought a second and
      // a third resolution of what this line already holds.
      const updateChannel = resolveMachineChannel(m.updateChannelOverride, fleetChannel)
      let target: string | undefined
      let targetUnavailableReason: string | undefined
      try {
        const published = channelTarget(updateChannel)
        target = published?.version
        targetUnavailableReason = published?.unavailableReason
      } catch {
        target = undefined
      }
      const facts = this.capabilityFacts(m, presence)
      const serverMoveEligibility =
        this.deps.hostMachine === null
          ? { eligible: false, reason: 'unsupported' as const }
          : deriveServerMoveEligibility({
              currentServer: m.id === this.deps.hostMachine?.id,
              online: !m.revokedAt && presence.daemon(m.id),
              reportedWireSchemaDigest: m.wireSchemaDigest,
              deliveryCaps: m.deliveryCaps,
            })
      listings.push({
        ...(m.revokedAt ? { use: 'denied' as const } : use ? { use: use(m.id) } : {}),
        // POD-1495: same contract as `use` one line up — supplied means evaluated,
        // omitted means NOT evaluated, and never "yes" by default.
        ...(owned ? { owned: owned(m.id) } : {}),
        // id / online / services / components / inventory all come from the ONE
        // projection `agentLoginCondition` and `factsSnapshot` also read, so the
        // three can never disagree about what a machine can run.
        ...facts,
        harnessVersions: (m.harnessVersions ?? []).map((report) => {
          const policy =
            HARNESS_VERSION_POLICIES[report.harness as keyof typeof HARNESS_VERSION_POLICIES]
          return {
            ...report,
            ...(policy
              ? {
                  verifiedThrough: policy.verifiedThrough,
                  unverified: gateHarnessVersion(policy, report.version) === 'unverified',
                }
              : {}),
          }
        }),
        name: m.name,
        hostname: m.hostname,
        lastSeenAt: m.lastSeenAt,
        ...(m.presenceSource ? { presenceSource: m.presenceSource } : {}),
        serviceAssignment: m.serviceAssignment,
        updateChannel,
        updateChannelOverride: m.updateChannelOverride,
        targetVersion: target ?? null,
        targetUnavailableReason: targetUnavailableReason ?? null,
        appVersion: m.appVersion,
        wireSchemaDigest: m.wireSchemaDigest,
        installKind: m.installKind,
        deliveryCaps: m.deliveryCaps,
        serverMoveEligibility,
        buildReportedAt: m.buildReportedAt,
        versionState: deriveVersionState(m.appVersion, target),
        ...(m.podiumManaged === false ? { podiumManaged: false } : {}),
      })
    }
    return listings
  }

  /**
   * Current login condition for a session's machine and harness.
   *
   * ONE RECORD, NOT A FLEET PROJECTION (POD-3858). The session projection asks
   * this once per session, and it used to answer by building the entire machine
   * listing — every row's target resolved through the update authority, each
   * resolution a config read — and then discarding all but one row. None of
   * that work is read here: the condition is a function of the machine's
   * presence, its structural components and its inventory, all already in
   * memory.
   */
  async agentLoginCondition(
    machineId: MachineId,
    agentKind: AgentKind,
  ): Promise<'logged-out' | undefined> {
    const machine = await this.deps.store.machines.getMachine(machineId)
    return machine
      ? agentLoginCondition(this.capabilityFacts(machine, await this.presenceNow()), agentKind)
      : undefined
  }

  /**
   * EVERY MACHINE FACT A PER-ROW PROJECTION NEEDS, RESOLVED ONCE (POD-3858).
   *
   * The session projection asks four questions per row — what is this machine
   * called, is it online, which channel does it follow, and is its harness
   * logged out — and asking the service each time made a per-fleet answer out
   * of a per-row question. A snapshot is built once per operation, from one
   * read of the machines table and the in-memory presence sets, and handed to
   * the pass that walks the rows; per-row code then calls nothing.
   *
   * IT IS A SNAPSHOT, AND THAT IS THE POINT: it answers for the fleet as it
   * stood when it was taken. Take it inside the operation that uses it, and do
   * not hold one across an await that could let a machine attach, detach or be
   * written — the next read sees the new rows, a snapshot already taken does not.
   *
   * A machine it was not built from answers "not known" — never a default that
   * reads like a live, named, logged-in host.
   */

  async factsSnapshot(): Promise<MachineFactsSnapshot> {
    const fleetChannel = await this.fleetChannel()
    const presence = await this.presenceNow()
    const byId = new Map<
      string,
      { facts: MachineCapabilityFacts; name: string; channel: UpdateChannel }
    >()
    for (const m of await this.machineRecords()) {
      byId.set(m.id, {
        facts: this.capabilityFacts(m, presence),
        name: m.name,
        channel: resolveMachineChannel(m.updateChannelOverride, fleetChannel),
      })
    }
    return {
      loginCondition: (machineId, agentKind) => {
        const entry = byId.get(machineId)
        return entry ? agentLoginCondition(entry.facts, agentKind) : undefined
      },
      name: (machineId) => byId.get(machineId)?.name ?? machineId,
      online: (machineId) => byId.get(machineId)?.facts.online ?? false,
      channel: (machineId) => byId.get(machineId)?.channel,
    }
  }

  /**
   * The ownership facts for every machine row — `machine-access.ts`'s
   * `MachineRowSource` (POD-1079).
   *
   * Separate from {@link listMachines} because that one builds the WIRE
   * projection: a client sees a machine's name, liveness and inventory, and does
   * not need to be told who owns it in order to be refused. One read of the
   * machines table per call; `ownershipSnapshotFromMachines` takes it once
   * per decision.
   */
  async ownershipRows(): Promise<
    {
      id: MachineId
      name: string
      revokedAt: string | null
      daemonAssigned: boolean
      daemonAvailable: boolean
    }[]
  > {
    const presence = await this.presenceNow()
    return (await this.machineRecords()).map((m) => ({
      id: m.id,
      revokedAt: m.revokedAt,
      name: m.name,
      daemonAssigned: m.serviceAssignment.agentExecution,
      daemonAvailable: presence.daemon(m.id),
    }))
  }

  /** The served descriptors a machine last reported (POD-4475, POD-8005), if any. */
  async savedHarnessDescriptors(
    machineId: MachineId,
  ): Promise<HarnessDescriptorWire[] | undefined> {
    const stored = await this.deps.store.machines.harnessDescriptorsJson(machineId)
    if (stored === undefined || stored === null) return undefined
    const parsed = z.array(HarnessDescriptorWire).safeParse(parseJsonText(stored))
    return parsed.success ? parsed.data : undefined
  }
}
