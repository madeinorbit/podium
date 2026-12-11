/**
 * THE PORTS OF THE API SERVICES (POD-8187; design "API without session objects", POD-8105,
 * section 3.1, "The port table").
 *
 * An api service (`api-services.ts`) reads and writes rows. Where one still needs the live part
 * of its workspace (a resident session, a daemon link, the event bus), that need is a NAMED PORT:
 * a function the service is built with, declared here, outside `live/`. Each port is a row of
 * {@link API_PORTS}: the service, the port, what it reaches, how it is resolved, and the task
 * that resolves it. Each owner removes its rows; POD-8190 asserts the table is empty.
 *
 * WIRING, PER ROLE. `composeApiServices` builds every service on the forwarders of
 * {@link openPorts}. In a process with the `machine` role the live composition binds each group
 * to today's live implementation (`relay.ts`, where it built the service before). In a process
 * without it nothing binds them: an open port called there throws {@link MachineRoleRequired}
 * (HTTP 503 `machine_role_required`) with the port's name, never a default value, never "not
 * running", never `undefined`.
 */
import type { AgentKind, MachineId, SessionId, UpdateChannel, WorkspaceId } from '@podium/model'
import type { LedgerWriter } from '@podium/sync'
import type { CommandPrincipal } from './command-principal'
import { MachineRoleRequired } from './machine-role-required'
import type { EffectExecutor } from './modules/effects/registry'
import type { InteractionServiceDeps } from './modules/interactions/service'
import type { IssueCommandDeps } from './modules/issues/command-ctx'
import type { IssueDeps } from './modules/issues/service/types'
import type { DaemonRpcService } from './modules/machines/rpc'
import type { MachinesService } from './modules/machines/service'
import type { MemoryLake } from './modules/memory/service'
import type { MessageGateDeps } from './modules/messages/gate'
import type { MessageDeliveryDeps } from './modules/messages/service'
import type { SessionLifecycle } from './modules/sessions/lifecycle'
import type { SessionSpawnResult } from './modules/sessions/session-start'
import type { RegistryModules } from './relay'
import type { RepoRegistry } from './repo-registry'

/** The tasks that resolve a port (design POD-8105, section 8.1), and the owners outside it. */
export type ApiPortOwner =
  | 'POD-7826'
  | 'POD-8024'
  | 'POD-8025'
  | 'POD-8026'
  | 'POD-8062'
  | 'POD-8064'
  | 'POD-8066'
  | 'POD-8076'
  | 'POD-8127'
  | 'POD-8131'
  | 'POD-8156'
  | 'POD-8161'
  | 'POD-8162'
  | 'POD-8163'
  | 'POD-8190'
  | 'POD-8195'

/** One port: a closure of an api service over the live part. */
export interface ApiPortRow {
  /** The `ApiServices` member. */
  readonly service: string
  /** The port's name, as the service's port group names it. */
  readonly port: string
  /** What it reaches in the machine process today. */
  readonly reaches: string
  /** What replaces it. */
  readonly resolution: string
  readonly owner: ApiPortOwner
}

type PortFunction = (...args: never[]) => unknown

/** A service's port group: every member a function. */
export type PortGroup<P> = { readonly [K in keyof P]: P[K] & PortFunction }

/** Every port name of a group, once: the literal `openPorts` takes, checked against `P`. */
export type PortNames<P> = { readonly [K in keyof P]: true }

/** A service's ports: the forwarders it is built with, and the binding of a machine process. */
export interface OpenPorts<P> {
  readonly service: string
  readonly names: readonly string[]
  /** The forwarders the service is built with: each calls the bound implementation or throws. */
  readonly call: P
  /** Wire the group to the live part of this process (a process with the `machine` role). */
  bind(live: P): void
  /** The live part went (the workspace was unloaded here): the ports are open again. */
  release(): void
}

/**
 * The ports of `service` in `workspaceId`'s api services, all open until a machine process binds
 * them. An open port throws {@link MachineRoleRequired} naming `service.port`.
 */
export function openPorts<P extends PortGroup<P>>(
  service: string,
  workspaceId: WorkspaceId,
  names: PortNames<P>,
): OpenPorts<P> {
  let live: P | undefined
  const list = Object.keys(names)
  const call = Object.fromEntries(
    list.map((name) => [
      name,
      (...args: unknown[]) => {
        if (live === undefined) throw new MachineRoleRequired(workspaceId, `${service}.${name}`)
        // `apply` on the bound object: a bound service instance keeps its `this`.
        return (live[name as keyof P] as (...a: unknown[]) => unknown).apply(live, args)
      },
    ]),
  ) as P
  return {
    service,
    names: list,
    call,
    bind: (next) => {
      live = next
    },
    release: () => {
      live = undefined
    },
  }
}

// ---------------------------------------------------------------------------
// THE PORT GROUPS. One group per live part an api service reaches, so that each owner removes
// a group (or its rows) in one diff, and the machine process binds a group to one object.
// ---------------------------------------------------------------------------

/** A session's facts and the lists of sessions, as the registry answers them (resident or row). */
export type SessionFactPorts = Pick<
  SessionLifecycle,
  | 'sessionById'
  | 'sessionsById'
  | 'listSessionsForIssue'
  | 'runningSessionFacts'
  | 'readSessionFacts'
  | 'readSessionSeatFacts'
  | 'readSessionFactsById'
  | 'readSessionFactsByIssue'
  | 'readSessionFactsByIssues'
  | 'readSessionFactsByWorktree'
  | 'readSessionIssueId'
>

/** A request's writes of a session's columns through the resident session. */
export interface SessionWritePorts {
  readonly setSessionIssueId: SessionLifecycle['setSessionIssueId']
  readonly setArchived: SessionLifecycle['setArchived']
  readonly clearOffer: SessionLifecycle['clearOffer']
  /** The dock's archive of its shell (`SessionStateService.setArchived`). */
  archiveSession(writer: Pick<LedgerWriter, 'commit'>, sessionId: SessionId): Promise<unknown>
}

/** Starting a session, and what a start reads of the machine process. */
export interface SessionRunPorts {
  readonly createSession: SessionLifecycle['createSession']
  readonly launchCredential: SessionLifecycle['launchCredential']
  /** Whether a session's agent reads its receipts over the runtime contract (in memory). */
  isAgentDriven(sessionId: SessionId): boolean
  /** The repository a machine already has at `repoPath` (the workspace service). */
  readonly findRepoOnMachine: NonNullable<IssueDeps['findRepoOnMachine']>
  /** A Concertmaster's lasting teammate (POD-7720), checked and briefed by its service. */
  readonly concertmasterTeammate: NonNullable<MessageGateDeps['concertmasterTeammate']>
  /** An agent's spawn: refused when no machine may run it (reads the daemon links). */
  refuseUnplaceable(
    principal: Exclude<CommandPrincipal, { kind: 'system' }>,
    input: { machineId?: MachineId; cwd: string; agentKind?: AgentKind },
  ): Promise<void>
  /** An agent's spawn record settled: the start's result, or its refusal thrown. */
  settledSpawnLaunch(effectId: string): Promise<SessionSpawnResult | { sessionId: string }>
}

type InboxDelivery = MessageDeliveryDeps['sessions']

/** A message handed to a session's inbox, and what the inbox holds (its queue in memory). */
export interface SessionInboxPorts {
  readonly sendText: InboxDelivery['sendText']
  readonly queueText: InboxDelivery['queueText']
  readonly interruptText: InboxDelivery['interruptText']
  readonly retractQueuedMessage: NonNullable<InboxDelivery['retractQueuedMessage']>
  readonly hasQueuedMessage: NonNullable<InboxDelivery['hasQueuedMessage']>
  readonly queuedMessagePosition: NonNullable<InboxDelivery['queuedMessagePosition']>
  readonly receiptSend: NonNullable<InboxDelivery['receiptSend']>
}

/** What the machines service answers from its daemon links (and the rows beside them). */
export type MachineLinkPorts = Pick<
  MachinesService,
  | 'hasDaemon'
  | 'listMachines'
  | 'resolveMachine'
  | 'resolveMachineForAgent'
  | 'defaultMachine'
  | 'ownershipRows'
  | 'onlineMachineIds'
  | 'machineHome'
>

/** The daemon request plane (`rpc`): a request answered over this process's link. */
export type DaemonRpcPorts = Pick<DaemonRpcService, 'repoOp' | 'listDir' | 'readTranscript'>

/** The transcript lake: its mirror of the daemons' transcripts and the ranged reads. */
export type TranscriptLakePorts = MemoryLake

/** Answering an agent's question: the keystrokes or the driver's reply, on the live session. */
export interface AnswerPorts {
  /** Deliver a person's answer to the agent (transcript menu, else typed text). */
  readonly deliver: InteractionServiceDeps['deliver']
  /** A menu the agent's CLI drew itself (no question in the transcript). */
  readonly deliverNativeMenu: NonNullable<InteractionServiceDeps['deliverNativeMenu']>
  /** Whether a runtime binding owns the ask (the resident session's bound driver). */
  readonly contractRouted: NonNullable<InteractionServiceDeps['contractRouted']>
  /** A structured ask's answer over the session's driver protocol. */
  readonly deliverStructured: NonNullable<InteractionServiceDeps['deliverStructured']>
  /** The tray's answer to an issue member's question (`issues.answer`). */
  readonly answerSessionQuestion: NonNullable<IssueCommandDeps['answerSessionQuestion']>
}

/** An issue's sessions, as the issue session lifecycle stops, deletes and attaches them. */
export interface IssueSessionPorts {
  readonly onIssueClosed: NonNullable<IssueDeps['onIssueClosed']>
  readonly deleteIssue: IssueCommandDeps['deleteIssue']
  readonly restoreIssue: IssueCommandDeps['restoreIssue']
  readonly stopIssueSessions: NonNullable<IssueCommandDeps['stopIssueSessions']>
  readonly attachSession: IssueCommandDeps['attachSession']
}

/** Podium's own model calls (the issue assistant): through the credential keeper. */
export interface ModelCallPorts {
  readonly complete: NonNullable<IssueDeps['complete']>
}

/** The fleet's update target (`UpdatesService`), the machine process's in memory. */
export interface UpdateTargetPorts {
  refreshTarget(channel: UpdateChannel): Promise<unknown>
}

/** The effect kinds this workspace serves: registered by the live composition. */
export interface EffectKindPorts {
  executor(kind: string): EffectExecutor | undefined
}

/**
 * The registry itself, for the sync families that still read its services
 * (`SyncFamilyState.modules`): the sync twin of the tRPC context's live bridge
 * (`familyState(ctx).modules`). Each family that reads it names its owner in `API_SURFACE`.
 */
export interface RegistryPorts {
  modules(): RegistryModules
  /** The repository registry of the fleet writes (`repos.add`, …), built on the registry. */
  fleetRepos(): RepoRegistry
}

/** Every port group of a workspace's api services. */
export interface ApiPortGroups {
  readonly registry: OpenPorts<RegistryPorts>
  readonly sessionFacts: OpenPorts<SessionFactPorts>
  readonly sessionWrites: OpenPorts<SessionWritePorts>
  readonly sessionRuns: OpenPorts<SessionRunPorts>
  readonly sessionInbox: OpenPorts<SessionInboxPorts>
  readonly machineLinks: OpenPorts<MachineLinkPorts>
  readonly daemonRpc: OpenPorts<DaemonRpcPorts>
  readonly transcriptLake: OpenPorts<TranscriptLakePorts>
  readonly answers: OpenPorts<AnswerPorts>
  readonly issueSessions: OpenPorts<IssueSessionPorts>
  readonly modelCalls: OpenPorts<ModelCallPorts>
  readonly updateTarget: OpenPorts<UpdateTargetPorts>
  readonly effectKinds: OpenPorts<EffectKindPorts>
}

/** Open every port group of `workspaceId`'s api services. */
export function openApiPorts(workspaceId: WorkspaceId): ApiPortGroups {
  return {
    sessionFacts: openPorts<SessionFactPorts>('sessionFacts', workspaceId, {
      sessionById: true,
      sessionsById: true,
      listSessionsForIssue: true,
      runningSessionFacts: true,
      readSessionFacts: true,
      readSessionSeatFacts: true,
      readSessionFactsById: true,
      readSessionFactsByIssue: true,
      readSessionFactsByIssues: true,
      readSessionFactsByWorktree: true,
      readSessionIssueId: true,
    }),
    sessionWrites: openPorts<SessionWritePorts>('sessionWrites', workspaceId, {
      setSessionIssueId: true,
      setArchived: true,
      clearOffer: true,
      archiveSession: true,
    }),
    sessionRuns: openPorts<SessionRunPorts>('sessionRuns', workspaceId, {
      createSession: true,
      launchCredential: true,
      isAgentDriven: true,
      findRepoOnMachine: true,
      concertmasterTeammate: true,
      refuseUnplaceable: true,
      settledSpawnLaunch: true,
    }),
    sessionInbox: openPorts<SessionInboxPorts>('sessionInbox', workspaceId, {
      sendText: true,
      queueText: true,
      interruptText: true,
      retractQueuedMessage: true,
      hasQueuedMessage: true,
      queuedMessagePosition: true,
      receiptSend: true,
    }),
    machineLinks: openPorts<MachineLinkPorts>('machineLinks', workspaceId, {
      hasDaemon: true,
      listMachines: true,
      resolveMachine: true,
      resolveMachineForAgent: true,
      defaultMachine: true,
      ownershipRows: true,
      onlineMachineIds: true,
      machineHome: true,
    }),
    daemonRpc: openPorts<DaemonRpcPorts>('daemonRpc', workspaceId, {
      repoOp: true,
      listDir: true,
      readTranscript: true,
    }),
    transcriptLake: openPorts<TranscriptLakePorts>('transcriptLake', workspaceId, {
      pathHint: true,
      triggerSweep: true,
      pauseMirroring: true,
      resumeMirroring: true,
      dispose: true,
      readWindow: true,
      hasPredecessors: true,
      onMirrorResult: true,
      pendingReadCount: true,
    }),
    answers: openPorts<AnswerPorts>('answers', workspaceId, {
      deliver: true,
      deliverNativeMenu: true,
      contractRouted: true,
      deliverStructured: true,
      answerSessionQuestion: true,
    }),
    issueSessions: openPorts<IssueSessionPorts>('issueSessions', workspaceId, {
      onIssueClosed: true,
      deleteIssue: true,
      restoreIssue: true,
      stopIssueSessions: true,
      attachSession: true,
    }),
    modelCalls: openPorts<ModelCallPorts>('modelCalls', workspaceId, { complete: true }),
    updateTarget: openPorts<UpdateTargetPorts>('updateTarget', workspaceId, {
      refreshTarget: true,
    }),
    effectKinds: openPorts<EffectKindPorts>('effectKinds', workspaceId, { executor: true }),
    registry: openPorts<RegistryPorts>('registry', workspaceId, {
      modules: true,
      fleetRepos: true,
    }),
  }
}

/** Release every group: the live composition that bound them went. */
export function releaseApiPorts(groups: ApiPortGroups): void {
  for (const group of Object.values(groups) as OpenPorts<unknown>[]) group.release()
}

const row = (
  service: string,
  port: string,
  owner: ApiPortOwner,
  reaches: string,
  resolution: string,
): ApiPortRow => ({ service, port, owner, reaches, resolution })

/**
 * EVERY OPEN PORT, one row each. `api-ports.test.ts` fails when a port group names a port
 * without a row, or a row names no port.
 */
export const API_PORTS: readonly ApiPortRow[] = [
  row(
    'sessionFacts',
    'sessionById',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'sessionsById',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'listSessionsForIssue',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'runningSessionFacts',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'readSessionFacts',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'readSessionSeatFacts',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'readSessionFactsById',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'readSessionFactsByIssue',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'readSessionFactsByIssues',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'readSessionFactsByWorktree',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionFacts',
    'readSessionIssueId',
    'POD-8162',
    'the session lifecycle: a resident session answers, else its row (issues, messages, gate, automations, approvals, interactions, dock)',
    'a read of the session rows, as an api process answers it (design 3.2)',
  ),
  row(
    'sessionWrites',
    'setSessionIssueId',
    'POD-8156',
    'the resident session, which writes the column and holds it in memory (issues)',
    'one row write; the machine process follows the row',
  ),
  row(
    'sessionWrites',
    'setArchived',
    'POD-8156',
    'the resident session, which writes the column and holds it in memory (issues)',
    'one row write; the machine process follows the row',
  ),
  row(
    'sessionWrites',
    'clearOffer',
    'POD-8156',
    'the resident session, which writes the column and holds it in memory (issues)',
    'one row write; the machine process follows the row',
  ),
  row(
    'sessionWrites',
    'archiveSession',
    'POD-8156',
    'the session state service: the resident shell archives itself (dockShells)',
    'one row write; the machine process follows the row',
  ),
  row(
    'sessionRuns',
    'createSession',
    'POD-8161',
    'the session lifecycle: placement, the launch, the PTY (issues, messages, gate, automations)',
    'a session.launch record the machine process runs',
  ),
  row(
    'sessionRuns',
    'launchCredential',
    'POD-8161',
    'the credential the launch resolves for its owner (gate)',
    'a session.launch record the machine process runs',
  ),
  row(
    'sessionRuns',
    'isAgentDriven',
    'POD-8161',
    'whether the resident session reads its receipts over the runtime contract (messages)',
    'a session.launch record the machine process runs',
  ),
  row(
    'sessionRuns',
    'findRepoOnMachine',
    'POD-8161',
    'the workspace service: where a machine already has the repository (issues)',
    'a session.launch record the machine process runs',
  ),
  row(
    'sessionRuns',
    'concertmasterTeammate',
    'POD-8161',
    'the Concertmaster service: checks and briefs a lasting teammate (gate)',
    'a session.launch record the machine process runs',
  ),
  row(
    'sessionRuns',
    'refuseUnplaceable',
    'POD-8161',
    'the daemon links a spawn is placed on (gate)',
    'a session.launch record the machine process runs',
  ),
  row(
    'sessionRuns',
    'settledSpawnLaunch',
    'POD-8161',
    'the start a spawn record ran (gate)',
    'a session.launch record the machine process runs',
  ),
  row(
    'sessionInbox',
    'sendText',
    'POD-8062',
    'the resident session inbox: a message handed on, its queue in memory (messages)',
    'a session.deliver record created with the queue row',
  ),
  row(
    'sessionInbox',
    'queueText',
    'POD-8062',
    'the resident session inbox: a message handed on, its queue in memory (messages)',
    'a session.deliver record created with the queue row',
  ),
  row(
    'sessionInbox',
    'interruptText',
    'POD-8062',
    'the resident session inbox: a message handed on, its queue in memory (messages)',
    'a session.deliver record created with the queue row',
  ),
  row(
    'sessionInbox',
    'retractQueuedMessage',
    'POD-8062',
    'the resident session inbox: a message handed on, its queue in memory (messages)',
    'a session.deliver record created with the queue row',
  ),
  row(
    'sessionInbox',
    'hasQueuedMessage',
    'POD-8062',
    'the resident session inbox: a message handed on, its queue in memory (messages)',
    'a session.deliver record created with the queue row',
  ),
  row(
    'sessionInbox',
    'queuedMessagePosition',
    'POD-8062',
    'the resident session inbox: a message handed on, its queue in memory (messages)',
    'a session.deliver record created with the queue row',
  ),
  row(
    'sessionInbox',
    'receiptSend',
    'POD-8062',
    'the resident session inbox: a message handed on, its queue in memory (messages)',
    'a session.deliver record created with the queue row',
  ),
  row(
    'machineLinks',
    'hasDaemon',
    'POD-8162',
    'the machines service: its daemon links (who is online) beside the machine rows (agentProfiles, issues, mail policy, workflows, automations, approvals, issueCommands)',
    'the machine rows and their stored presence',
  ),
  row(
    'machineLinks',
    'listMachines',
    'POD-8162',
    'the machines service: its daemon links (who is online) beside the machine rows (agentProfiles, issues, mail policy, workflows, automations, approvals, issueCommands)',
    'the machine rows and their stored presence',
  ),
  row(
    'machineLinks',
    'resolveMachine',
    'POD-8162',
    'the machines service: its daemon links (who is online) beside the machine rows (agentProfiles, issues, mail policy, workflows, automations, approvals, issueCommands)',
    'the machine rows and their stored presence',
  ),
  row(
    'machineLinks',
    'resolveMachineForAgent',
    'POD-8162',
    'the machines service: its daemon links (who is online) beside the machine rows (agentProfiles, issues, mail policy, workflows, automations, approvals, issueCommands)',
    'the machine rows and their stored presence',
  ),
  row(
    'machineLinks',
    'defaultMachine',
    'POD-8162',
    'the machines service: its daemon links (who is online) beside the machine rows (agentProfiles, issues, mail policy, workflows, automations, approvals, issueCommands)',
    'the machine rows and their stored presence',
  ),
  row(
    'machineLinks',
    'ownershipRows',
    'POD-8162',
    'the machines service: its daemon links (who is online) beside the machine rows (agentProfiles, issues, mail policy, workflows, automations, approvals, issueCommands)',
    'the machine rows and their stored presence',
  ),
  row(
    'machineLinks',
    'onlineMachineIds',
    'POD-8162',
    'the machines service: its daemon links (who is online) beside the machine rows (agentProfiles, issues, mail policy, workflows, automations, approvals, issueCommands)',
    'the machine rows and their stored presence',
  ),
  row(
    'machineLinks',
    'machineHome',
    'POD-8162',
    'the machines service: its daemon links (who is online) beside the machine rows (agentProfiles, issues, mail policy, workflows, automations, approvals, issueCommands)',
    'the machine rows and their stored presence',
  ),
  row(
    'daemonRpc',
    'repoOp',
    'POD-8025',
    'the daemon request plane: a git change over the link (issues)',
    'a machine command record',
  ),
  row(
    'daemonRpc',
    'listDir',
    'POD-8024',
    'the daemon request plane: a directory listing over the link (issueArtifacts)',
    'a machine query',
  ),
  row(
    'daemonRpc',
    'readTranscript',
    'POD-8163',
    'the daemon request plane: a transcript read over the link (interactions)',
    'a machine query',
  ),
  row(
    'transcriptLake',
    'pathHint',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'transcriptLake',
    'triggerSweep',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'transcriptLake',
    'pauseMirroring',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'transcriptLake',
    'resumeMirroring',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'transcriptLake',
    'dispose',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'transcriptLake',
    'readWindow',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'transcriptLake',
    'hasPredecessors',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'transcriptLake',
    'onMirrorResult',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'transcriptLake',
    'pendingReadCount',
    'POD-8163',
    "the transcript lake: its mirror's paced loops and ranged reads over the daemon links (memory)",
    'a transcript query',
  ),
  row(
    'answers',
    'deliver',
    'POD-8064',
    'the resident session: the answer typed into its terminal (interactions)',
    'an answer record the machine process delivers',
  ),
  row(
    'answers',
    'deliverNativeMenu',
    'POD-8064',
    'the resident session: a menu its CLI drew (interactions)',
    'an answer record the machine process delivers',
  ),
  row(
    'answers',
    'contractRouted',
    'POD-8064',
    'the resident session: whether its driver is bound (interactions)',
    'an answer record the machine process delivers',
  ),
  row(
    'answers',
    'deliverStructured',
    'POD-8064',
    'the runtime gateway: a structured answer over the driver protocol (interactions)',
    'an answer record the machine process delivers',
  ),
  row(
    'answers',
    'answerSessionQuestion',
    'POD-8064',
    "the resident session and its inbox: the tray's answer (issueCommands)",
    'an answer record the machine process delivers',
  ),
  row(
    'issueSessions',
    'onIssueClosed',
    'POD-8156',
    'the issue session lifecycle: a closed issue stops its sessions (issues)',
    'row writes the machine process follows',
  ),
  row(
    'issueSessions',
    'deleteIssue',
    'POD-8156',
    'the issue session lifecycle: a delete ends its sessions (issueCommands)',
    'row writes the machine process follows',
  ),
  row(
    'issueSessions',
    'restoreIssue',
    'POD-8156',
    'the issue session lifecycle (issueCommands)',
    'row writes the machine process follows',
  ),
  row(
    'issueSessions',
    'stopIssueSessions',
    'POD-8156',
    'the issue session lifecycle: park every member, free the worktree (issueCommands)',
    'row writes the machine process follows',
  ),
  row(
    'issueSessions',
    'attachSession',
    'POD-8156',
    'the issue attach service: the resident session moves to the issue (issueCommands)',
    'row writes the machine process follows',
  ),
  row(
    'modelCalls',
    'complete',
    'POD-8161',
    "the credential keeper: Podium's own model call (issues: the assistant)",
    'a model call through a credential row (owner to be confirmed by POD-6951)',
  ),
  row(
    'updateTarget',
    'refreshTarget',
    'POD-8131',
    "the updates service: the fleet's channel target in memory (instance setup)",
    'the target read from the settings row',
  ),
  row(
    'registry',
    'modules',
    'POD-8190',
    "the registry's services, for a sync family that still reads them (the sync twin of the tRPC live bridge; each family's owner is its API_SURFACE row)",
    'the family reads ApiServices',
  ),
  row(
    'registry',
    'fleetRepos',
    'POD-8195',
    'the repository registry of the fleet writes (repos.add, setPrefix, ...), built on the registry',
    'rows and a machine query (POD-8191)',
  ),
  row(
    'effectKinds',
    'executor',
    'POD-8161',
    'the effect kinds the live composition registers (effects; POD-8161 walks every kind)',
    'the kinds as data, the same in every process',
  ),
]
