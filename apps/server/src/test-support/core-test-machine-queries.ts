/**
 * Machine queries across real Core processes (POD-8022, POD-8030): the test kinds defined with
 * the server (`test.echo`, which the test's daemon answers, and the secret `test.secret`), a
 * query asked by server code in one process, the machine's row of `machine_links` as a process
 * reads it, the statements a process runs on that table, and a search of every table for a
 * marker. Defined in every Core and in every background worker child before they start.
 */
import {
  asIssueId,
  asMachineId,
  asUserId,
  type CredentialId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import type { DesktopFramePicture } from '@podium/protocol'
import { MACHINE_QUERY_KINDS, machineQueryKind, TEST_ECHO_QUERY } from '@podium/protocol'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { ApiServices } from '../api-services'
import type { SessionRegistry } from '../live/relay'
import { DESKTOP_FRAME_READ } from '../modules/desktop/live-control'
import type { DesktopTopic } from '../modules/desktop/topic'
import { memoryBreakdownRoots } from '../modules/hosts/memory-roots'
import { complete } from '../modules/inference/complete'
import { onMachineTransport } from '../modules/inference/on-machine'
import { defineQueryKind, isMachineQueryRefused } from '../modules/machine-queries'
import type { LinkRows } from '../modules/machine-queries/link-rows'
import type { MachineQueryService } from '../modules/machine-queries/service'
import type { SessionStore } from '../store'
import { probeStatements } from '../store/executor/statement-probe'
import { storeEngineFor } from '../store-database'
import { countStatements } from './statement-count'
import { storeSql } from './store-sql'

/** A secret kind of the tests: never asked by a member, crosses only a private pipe. */
export const TEST_SECRET_QUERY = machineQueryKind({
  kind: 'test.secret',
  request: z.object({ text: z.string().max(4096) }),
  answer: z.object({ text: z.string(), padding: z.string().optional() }),
  maxAnswerBytes: 1024,
  timeoutMs: 5_000,
  askedBy: ['server'],
  secret: true,
})

let defined = false

/** Define the test kinds with the server's registry, once per process. */
export function defineCoreTestQueryKinds(): void {
  if (defined) return
  defined = true
  defineQueryKind({ kind: TEST_ECHO_QUERY, mayAsk: () => {} })
  defineQueryKind({ kind: TEST_SECRET_QUERY })
}

export type CoreMachineQueriesOp =
  /** Ask as server code in this process: the answer, or the refusal's reason; its duration. */
  | {
      op: 'ask'
      machineId: string
      kind:
        | 'dir.browse'
        | 'github.status'
        | 'test.echo'
        | 'test.secret'
        | 'git.read'
        | 'checkout.scan'
      request: unknown
      /** Count the statements on `machine_links` the ask ran on this process's connection. */
      countStatements?: boolean
    }
  /**
   * Act on a session's desktop as server code in this process (POD-8123): the live control kind
   * `desktop.act`, as the desktop service sends it. The outcome, or the refusal's reason.
   */
  | { op: 'act'; machineId: string; sessionId: string; action: unknown; timeoutMs?: number }
  /** The link holder's newest desktop picture of a session (`desktop.frame`), or the refusal. */
  | { op: 'desktopFrame'; machineId: string; sessionId: string }
  /** Hold a picture in this process's desktop topic, as a watched desktop's publish leaves it. */
  | { op: 'holdDesktopFrame'; machineId: string; sessionId: string; frame: DesktopFramePicture }
  /** The machine's row of `machine_links`, as this process reads it; null without one. */
  | { op: 'link'; machineId: string }
  | { op: 'checkoutFacts'; machineId: string }
  | { op: 'worktreesChanged'; machineId: string; repoPath: string }
  /** Write the machine's row as another holder would: a row replaced in between. */
  | { op: 'hold'; machineId: string; holder: string; address: string }
  /** Start recording the writes of the link holder's rows and the statements on `machine_links`. */
  | { op: 'watchLinkStatements' }
  /** Stop recording and answer what was recorded: {@link LinkWrites}. */
  | { op: 'linkStatements' }
  /** Queries waiting on this process's own links. */
  | { op: 'inFlight' }
  /** Does this process hold the machine's link, and how many row writes still wait? */
  | { op: 'linkSettled'; machineId: string }
  /** Every table whose rows hold `marker`, and the change-log rows of `machine_links`. */
  | { op: 'search'; marker: string }
  /** What this process's machines service holds of the machine's credential: {@link CredentialHeld}. */
  | { op: 'credentialHeld'; machineId: string }
  /** A ChatGPT login credential of the machine's custodian, with the login's fingerprint. */
  | { op: 'codexLogin'; machineId: string; fingerprint: string }
  /**
   * Podium's own model call on that credential, wired as `relay.ts` wires it (POD-8028): the
   * answer's text or the error's sentence, and how long it took.
   */
  | { op: 'codexComplete'; credentialId: string; actingUserId: string; text: string }
  /**
   * An issue artifact snapshot of a machine folder by this process's api services (POD-8079):
   * the folder walk asks `file.list` and the pull `file.asset`. The stored files, or the error.
   */
  | { op: 'snapshotArtifact'; machineId: string; root: string; sourcePath: string }

/**
 * What one process's `MachinesService` holds in memory of a machine's credential (POD-8107):
 * the connections registered for it, whether it holds the machine's link, and whether its
 * local refresh has fenced the machine as revoked.
 */
export interface CredentialHeld {
  readonly connections: number
  readonly linked: boolean
  readonly revoked: boolean
}

/** The link holder's row writes (repository calls) and the statements on `machine_links`. */
export interface LinkWrites {
  readonly writes: string[]
  readonly statements: string[]
}

const KINDS = {
  'checkout.scan': MACHINE_QUERY_KINDS.checkoutScan,
  'git.read': MACHINE_QUERY_KINDS.gitRead,
  'dir.browse': MACHINE_QUERY_KINDS.dirBrowse,
  'github.status': MACHINE_QUERY_KINDS.githubStatus,
  'test.echo': TEST_ECHO_QUERY,
  'test.secret': TEST_SECRET_QUERY,
} as const

/**
 * What the helper asks through (POD-8102): a process with the `machine` role hands its permanent
 * registry; any other holds no session object and asks through a service that holds no link.
 */
export interface CoreMachineQueriesTarget {
  readonly store: SessionStore
  readonly queries: MachineQueryService
  readonly registry: SessionRegistry | undefined
  /** The workspace's api services, where this process composes them. */
  readonly services?: Pick<ApiServices, 'issueArtifacts'> | undefined
}

export function coreTestMachineQueries(target: CoreMachineQueriesTarget) {
  const { store, queries, registry, services } = target
  const live = (): SessionRegistry => {
    if (!registry) throw new Error('this core holds no live composition')
    return registry
  }
  let watched: LinkWrites | undefined
  let detach: (() => void) | undefined
  return async (op: CoreMachineQueriesOp): Promise<unknown> => {
    if (op.op === 'worktreesChanged') {
      live().services.issues.reports.store.deps.onWorktreesChanged?.(
        op.repoPath,
        asMachineId(op.machineId),
      )
      return null
    }
    if (op.op === 'checkoutFacts') {
      const machineId = asMachineId(op.machineId)
      return {
        roots: await memoryBreakdownRoots(store, machineId),
        repos: await store.repos.listRepos(machineId),
        checkouts: await store.checkouts.ofMachine(machineId),
      }
    }
    if (op.op === 'ask') {
      const ask = async () => {
        const started = performance.now()
        try {
          const answer = await queries.ask(
            KINDS[op.kind],
            asMachineId(op.machineId),
            op.request as never,
          )
          return { ok: true, answer, ms: performance.now() - started }
        } catch (error) {
          if (!isMachineQueryRefused(error)) throw error
          return { ok: false, reason: error.reason, ms: performance.now() - started }
        }
      }
      if (!op.countStatements) return await ask()
      // Other work of this process shares the connection's probe: only `machine_links` counts.
      const counted = await countStatements(store, ask)
      let statements = 0
      for (const [key, count] of counted.byQuery)
        if (key.includes('machine_links')) statements += count
      return { ...counted.result, statements }
    }
    if (op.op === 'act') {
      const started = performance.now()
      try {
        const outcome = await queries.act(
          MACHINE_QUERY_KINDS.desktopAct,
          asMachineId(op.machineId),
          { sessionId: op.sessionId as SessionId, action: op.action as never },
          op.timeoutMs === undefined ? {} : { timeoutMs: op.timeoutMs },
        )
        return { ok: true, outcome, ms: performance.now() - started }
      } catch (error) {
        if (!isMachineQueryRefused(error)) throw error
        return { ok: false, reason: error.reason, ms: performance.now() - started }
      }
    }
    if (op.op === 'desktopFrame') {
      try {
        const answer = await queries.readHolder(DESKTOP_FRAME_READ, asMachineId(op.machineId), {
          sessionId: op.sessionId,
        })
        return { ok: true, answer }
      } catch (error) {
        if (!isMachineQueryRefused(error)) throw error
        return { ok: false, reason: error.reason }
      }
    }
    if (op.op === 'holdDesktopFrame') {
      // The topic a watched desktop's publishes fill: held as a viewer's subscribe and the
      // machine's publish leave it, without a viewer's socket.
      const routing = live().topics as unknown as {
        deps: { producers: Record<string, unknown> }
      }
      const topic = routing.deps.producers['session.desktop'] as DesktopTopic
      const held = (topic as unknown as { held: Map<string, unknown> }).held
      held.set(op.sessionId, {
        machineId: asMachineId(op.machineId),
        value: { state: 'live' },
        picture: op.frame,
      })
      return null
    }
    if (op.op === 'link') return (await store.machineLinks.of(asMachineId(op.machineId))) ?? null
    if (op.op === 'hold') {
      await store.machineLinks.hold(asMachineId(op.machineId), op.holder, op.address, Date.now())
      return null
    }
    if (op.op === 'watchLinkStatements') {
      detach?.()
      const seen: LinkWrites = { writes: [], statements: [] }
      watched = seen
      const stopProbe = probeStatements(store as never, (observation) => {
        if (observation.key.includes('machine_links')) seen.statements.push(observation.key)
      })
      // The link holder writes through this repository instance: count its calls.
      const links = store.machineLinks
      const original = { hold: links.hold, release: links.release, releaseAll: links.releaseAll }
      links.hold = async (...args) => {
        seen.writes.push('hold')
        return await original.hold.apply(links, args)
      }
      links.release = async (...args) => {
        seen.writes.push('release')
        return await original.release.apply(links, args)
      }
      links.releaseAll = async (...args) => {
        seen.writes.push('releaseAll')
        return await original.releaseAll.apply(links, args)
      }
      detach = () => {
        stopProbe()
        links.hold = original.hold
        links.release = original.release
        links.releaseAll = original.releaseAll
      }
      return null
    }
    if (op.op === 'linkStatements') {
      detach?.()
      detach = undefined
      const seen = watched ?? { writes: [], statements: [] }
      watched = undefined
      return seen
    }
    if (op.op === 'inFlight') return queries.inFlight
    if (op.op === 'linkSettled') {
      const rows = (live() as unknown as { machineLinkRows: LinkRows }).machineLinkRows
      return {
        linked: live().live.machines.linkedHere(asMachineId(op.machineId)),
        pending: rows.pending,
      }
    }
    if (op.op === 'credentialHeld') {
      const machineId = asMachineId(op.machineId)
      const machines = live().live.machines as unknown as {
        credentialConnections: ReadonlyMap<string, ReadonlySet<unknown>>
        revokedMachines: ReadonlyMap<string, string>
      }
      return {
        connections: machines.credentialConnections.get(machineId)?.size ?? 0,
        linked: live().live.machines.linkedHere(machineId),
        revoked: machines.revokedMachines.has(machineId),
      } satisfies CredentialHeld
    }
    if (op.op === 'codexLogin') {
      const owner = await store.machines.custodian(asMachineId(op.machineId))
      if (!owner) throw new Error(`machine ${op.machineId} has no custodian`)
      const credential = await store.credentials.insert({
        ownerUserId: owner,
        label: 'ChatGPT login',
        type: 'openai.chatgpt-login',
        identity: { fingerprint: op.fingerprint },
      })
      return { credentialId: credential.id, actingUserId: owner }
    }
    if (op.op === 'codexComplete') {
      return await codexCall(
        {
          store,
          onMachine: onMachineTransport({
            store,
            queries,
            ...(registry
              ? {
                  linked: (machineId: MachineId) => registry.live.machines.linkedHere(machineId),
                }
              : {}),
          }),
        },
        op,
      )
    }
    if (op.op === 'snapshotArtifact') {
      if (!services) throw new Error('this core composes no api services')
      try {
        const snap = await services.issueArtifacts.snapshot({
          issueId: asIssueId('snapshot-walk'),
          machineId: asMachineId(op.machineId),
          root: op.root,
          sourcePath: op.sourcePath,
        })
        return { files: snap.files.map((file) => file.path).sort(), entry: snap.entry }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
    return await search(store, op.marker)
  }
}

/** One model call on the on-machine route; never throws, so a test reads the outcome. */
export async function codexCall(
  deps: Parameters<typeof complete>[0],
  op: { credentialId: string; actingUserId: string; text: string },
): Promise<{ ok: boolean; text?: string; error?: string; ms: number }> {
  const started = performance.now()
  try {
    const result = await complete(deps, {
      credentialId: op.credentialId as CredentialId,
      model: 'gpt-fixture',
      messages: [{ role: 'user', content: op.text }],
      actingUserId: asUserId(op.actingUserId),
    })
    return { ok: true, text: result.text, ms: performance.now() - started }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ms: performance.now() - started,
    }
  }
}

/** Every table of the database whose rows, as text, hold `marker`. */
async function search(store: SessionStore, marker: string): Promise<string[]> {
  const raw = storeSql(store)
  // A pg Core is handed its database's URL; a SQLite one opens the state folder's file.
  const pg = storeEngineFor(process.env.PODIUM_DATABASE_URL ?? '') === 'pg'
  const tables = await raw.all<{ name: string }>(
    pg
      ? sql`SELECT table_name AS name FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`
      : sql`SELECT name FROM sqlite_master WHERE type = 'table'`,
  )
  const found: string[] = []
  for (const { name } of tables) {
    const rows = await raw.all<Record<string, unknown>>(sql`SELECT * FROM ${sql.identifier(name)}`)
    const text = JSON.stringify(rows, (_key, value) =>
      typeof value === 'bigint'
        ? String(value)
        : value instanceof Uint8Array
          ? Buffer.from(value).toString('latin1')
          : value,
    )
    if (text?.includes(marker)) found.push(name)
  }
  return found
}
