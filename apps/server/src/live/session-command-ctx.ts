/**
 * THE SESSION COMMAND CONTEXT OF THE MACHINE PROCESS (POD-8167): a transport's authenticated
 * capability turned into a {@link SessionCommandCtx} over the resident sessions, for the runs that
 * act on them here (a `session.launch` run, the agent relay arm) and a test's hand-built context.
 *
 * Both transports build the context the SAME way. A transport that built its own principal would
 * be a second answer to "who is calling", which is the failure D7 exists to prevent. Moved here
 * from `modules/sessions/command-ctx.ts`, which keeps the row-only machine listing a request reads.
 */

import type { TransportTag } from '@podium/commands'
import type { Capability, SessionId } from '@podium/model'
import { ownershipSnapshotFromMachines } from '../machine-access'
import type { MachineListing } from '../modules/machines/service'
import {
  type FleetRepoRow,
  machinesForPrincipal,
  usableRepos,
} from '../modules/sessions/command-ctx'
import {
  SessionCommandCtx,
  type SessionCommandDeps,
  type SessionCommandServices,
} from '../modules/sessions/command-plane'
import type { SessionWriter } from '../modules/sessions/lifecycle'
import { type LifecycleEditParts, lifecycleEditsFor } from '../modules/sessions/lifecycle-edits'
import { asyncSessionIssueAccess } from '../modules/sessions/session-access'
import { sessionPrincipal } from '../modules/sessions/session-principal'
import type { LiveServices, MachineServices } from './live-services'

/** Explicit L3 command service: core session capabilities plus atomic issue workflows. */
export function sessionCommandServices({ live }: MachineServices): SessionCommandServices {
  const sessions = live.sessions
  const issueSessions = live.issueSessionLifecycle
  return {
    createSession: sessions.createSession.bind(sessions),
    launchCredential: sessions.launchCredential.bind(sessions),
    workspace: sessions.workspace,
    // The direct kill of the plane's hand-built contexts (`command-plane.ts`);
    // the routes kill through `records.session.remove`.
    killSession: (input) => sessions.killSession(sessions.serverWriter, input),
    hibernateSession: sessions.hibernateSession.bind(sessions),
    // A hand-built context's writes are the composition's; a command's context
    // binds its own writer (sessionCommandCtx), POD-6602.
    answerAskUserQuestion: (input) =>
      sessions.answerAskUserQuestion({ ...input, writer: sessions.serverWriter }),
    // A hand-built context's continue is written as the composition gives it;
    // a command's context binds its own writer (sessionCommandCtx).
    continueSession: (input: { sessionId: SessionId }) =>
      sessions.continueSession(sessions.serverWriter, input),
    sessionById: sessions.sessionById.bind(sessions),
    resumeSession: issueSessions.resumeSession.bind(issueSessions),
    resurrectSession: issueSessions.resurrectSession.bind(issueSessions),
    stopSession: issueSessions.stopSession.bind(issueSessions),
  }
}
/**
 * Build the per-call context.
 *
 * The delegation index reads `spawnedBy` — today's agent-ancestry provenance —
 * so a sub-agent's chain is walked from live rows rather than from anything the
 * caller supplied. `onBehalfOfFor` is absent until POD-1075 lands accounts, so
 * every chain roots at the instance's one human.
 */
export async function sessionCommandCtx(
  parts: MachineServices,
  capability: Capability,
  overrideScope?: boolean,
  /**
   * Which transport is asking. Load-bearing, not decoration: the mail port below
   * runs ADR 3 D3's default-closed exposure check with it, so a transport that
   * `mail.send` does not name cannot reach delivery through the chat path
   * either. Defaults to the relay — the narrower of the two, so a caller that
   * forgets to say gets the stricter answer rather than the looser one.
   */
  transport: TransportTag = 'relay',
  /**
   * THE WRITER OF THE COMMAND THIS CONTEXT SERVES (ADR 12 D9, POD-6601): the
   * sync handler's own, or the named origin of the run that acts for it (a
   * launch). The issue rows a session command writes (a claimed upload, a
   * start's draft) and a send's wake record are written with it. A context
   * built for reads, or for a route that writes through `submit`, has none,
   * and refuses such a write.
   */
  writer?: SessionWriter,
): Promise<SessionCommandCtx> {
  const writerFor = (what: string): SessionWriter => {
    if (writer === undefined) throw new Error(`${what}: this command context has no writer`)
    return writer
  }
  const { services, live } = parts
  const sessions = live.sessions
  const issues = services.issues
  const commandSessions: SessionCommandServices = {
    ...sessionCommandServices(parts),
    // An agent's continue is a message (POD-4846), the command's own write (POD-6602).
    // A context built by hand, outside any command, continues as the server's
    // own, as its kill does.
    continueSession: (input: { sessionId: SessionId }) =>
      sessions.continueSession(writer ?? sessions.serverWriter, input),
    answerAskUserQuestion: (input) =>
      sessions.answerAskUserQuestion({ ...input, writer: writer ?? sessions.serverWriter }),
  }
  const principal = await sessionPrincipal(live, capability)
  const deps: SessionCommandDeps = {
    holdUpload: async (input) =>
      await services.pendingUploads.put({ ...input, memberStarted: principal.kind === 'user' }),
    claimUploads: async (issueId, input) =>
      await issues.crud.panelChatUploadsClaim(writerFor('claimUploads'), issueId, input),
    uploadsAtRest: async (issueId, input) =>
      await issues.crud.panelChatUploadsAtRest(issueId, input),
    // From the row (POD-8068): a session waiting for its first hand-over is not resident yet,
    // and its uploads are held like any other agent session's.
    isAgentDriven: async (sessionId) => {
      const row = await sessions.sessionById(sessionId)
      return row !== undefined && row.agentKind !== 'shell'
    },
    // THE CHAT PATHS' SEND, as a dispatch of the `mail.send` contract (POD-729).
    //
    // The capability is closed over HERE, at the composition root, so no handler
    // takes a principal as an argument and none can invent one — the same rule
    // the rest of this function follows. The send answers at once for every
    // session: it never waits on the agent's turn [POD-4661], so a Stop or the
    // next message right behind it is never queued behind a delivery poll.
    //
    mailSend: async (input) => {
      const result = await services.messageGate.dispatch(
        capability,
        overrideScope,
        'send',
        input,
        transport,
        // Inside the command's write the send is written with its writer; a
        // context with none (outside every write) sends through the entry point.
        writer,
      )
      if (result === undefined) throw new Error(`mail.send is not exposed on ${transport}`)
      return result
    },
    createDraftIssue: async (repoPath, agentKind, issueId, ownership) =>
      await issues.attention.createDraftFor(
        writerFor('createDraftIssue'),
        repoPath,
        agentKind,
        issueId,
        ownership,
      ),
    attachDraftArtifacts: async (issueId, artifacts) => {
      for (const artifact of artifacts) {
        await issues.crud.panelArtifactUpload(writerFor('attachDraftArtifacts'), issueId, artifact)
      }
    },
    discardUnlaunchedDraft: async (issueId) =>
      await issues.attention.discardUnlaunchedDraft(issueId),
    access: {
      sessionById: async (sessionId) => await sessions.sessionById(sessionId),
      // Unambiguous prefix only (POD-4536) — ids by a range read on the primary
      // key, never the full projection. Consulted only after an exact miss.
      sessionIdsWithPrefix: async (prefix) =>
        (await sessions.readSessionFactsByIdPrefix(prefix)).map((s) => s.sessionId),
      // The private-class gate (POD-6283): the session's own owner only.
      ownerOf: async (sessionId) => (await sessions.sessionOwner(sessionId))?.owner,
      issues: asyncSessionIssueAccess(issues),
    },
    placeShellImage: async (input) => await services.shellImageUploads.place(principal, input),
    ...machineSessionPorts(parts, commandSessions),
    credentialSwitch: live.credentialSwitch,
    ownership: await ownershipSnapshotFromMachines(live.machines),
    // THE composition root's ledger (POD-382), never a fresh one: one receipt
    // store for every transport, so a retry on the other transport replays.
    mutations: services.mutations,
    // The lifecycle routes onto `records.session.*` (POD-6356). Their
    // contracts are operator-only (tRPC and the in-process MCP; never the
    // relay), and `records.session.*` is served over tRPC, so the envelope is
    // submitted as a tRPC call.
    lifecycleEdits: lifecycleEditsFor(
      machineLifecycleEditParts(parts),
      principal,
      overrideScope,
      writer,
    ),
  }
  return new SessionCommandCtx(deps, principal, overrideScope, commandSessions)
}

/**
 * The fleet as ONE principal may see it, with its `use` decision attached —
 * readiness §3.1.4 M5's "the spawn surface must not OFFER a machine the
 * principal lacks `use` on", applied where the offer is actually made.
 *
 * Two different operations, and collapsing them would be the M2 mistake:
 *  - machines the principal cannot SEE are FILTERED OUT, because for them the
 *    machine does not exist (D18.5 / D20);
 *  - machines it can see carry `use`, so the client's existing predicate
 *    (`agentCapabilityRejection`, which checks the denial FIRST, before
 *    liveness) refuses them with a reason that is not "offline".
 *
 * Today's single-account default sees everything and uses everything, so this is
 * behaviour-preserving; it is the seam POD-1079 fills, not a new policy.
 */
export async function visibleMachinesFor(
  live: Pick<LiveServices, 'machines' | 'sessions'>,
  capability: Capability,
): Promise<MachineListing[]> {
  // Resolved in the workspace's own store (POD-7558): an agent's human is its
  // root session's owner here, never the on-behalf-of its capability names.
  return await machinesForPrincipal(live, await live.sessions.principalFor(capability))
}

/**
 * THE FLEET VIEW (POD-1386) — the machine projection plus the checkout paths that
 * make it ACTIONABLE, for `podium machine list`.
 *
 * An enumeration without repos cannot answer "which machine can take this work",
 * because work is placed into a checkout. But repo rows are stored unscoped —
 * `listRepos()` returns every row on every machine — so joining them naively
 * would disclose checkout paths on machines the caller cannot even see, a worse
 * leak than the gap this closes.
 *
 * The cut is `use`, not `see`, and it is the same line the model already draws
 * around `inventory`: both a machine's harnesses and its checkouts answer "what
 * can I run on your hardware, and as whom" (readiness §3.1.4 M2), which is a
 * code-execution question. A principal with `see` alone learns that the machine
 * exists and whether it is alive — and nothing about what is on it.
 *
 * SEPARATE FROM THE PROJECTION, ON PURPOSE. `machines` here IS
 * `visibleMachinesFor`'s output, unmodified: this function adds a join, never a
 * second scoping rule. Widen the projection and this follows; fork it and the two
 * drift with nobody watching.
 */
export async function fleetViewFor(
  live: Pick<LiveServices, 'machines' | 'sessions'>,
  capability: Capability,
  allRepos: FleetRepoRow[],
): Promise<{
  machines: MachineListing[]
  repos: FleetRepoRow[]
}> {
  const machines = await visibleMachinesFor(live, capability)
  return { machines, repos: usableRepos(machines, allRepos) }
}

/** The lifecycle edits' parts in the machine process: its api services, and its self-stop marks. */
export function machineLifecycleEditParts({ services, live }: MachineServices): LifecycleEditParts {
  return {
    syncWrite: services.syncWrite,
    effects: services.effects,
    pendingUploads: services.pendingUploads,
    lifecycleWishes: services.lifecycleWishes,
    revisionOf: async (sessionId) =>
      (await live.sessions.desiredStateOf(sessionId))?.lifecycle.revision,
    selfStops: live.sessionLifecycleController,
  }
}

/**
 * The plane's session reads and its continue, in the machine process: its session service's
 * own, for a `session.launch` run, the relay arm and a test's hand-built context.
 */
export function machineSessionPorts(
  parts: MachineServices,
  commandSessions: Pick<SessionCommandServices, 'continueSession'> = sessionCommandServices(parts),
): Pick<
  SessionCommandDeps,
  'sessionRow' | 'continueSession' | 'explicitWakeSelection' | 'wakeTarget'
> {
  const sessions = parts.live.sessions
  return {
    sessionRow: async (sessionId) => await sessions.sessionById(sessionId),
    continueSession: async (input) => await commandSessions.continueSession(input),
    explicitWakeSelection: async (sessionId, wake) =>
      await sessions.explicitWakeSelection(sessionId, wake),
    wakeTarget: async (sessionId) => {
      const row = await sessions.sessionById(sessionId)
      const resume = (row as { resume?: { kind: string; value: string } } | undefined)?.resume
      if (!row || !resume) return undefined
      return {
        sessionId,
        agentKind: row.agentKind,
        cwd: row.cwd,
        resume,
        ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
      }
    },
  }
}
