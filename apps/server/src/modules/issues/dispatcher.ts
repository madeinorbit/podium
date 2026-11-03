/**
 * THE IN-PROCESS ISSUE COMMAND SURFACE — the third of the three concerns
 * `registry.ts` used to hold (POD-1398).
 *
 * The table declares WHAT the commands are; this declares HOW one is run. It is
 * the only consumer that needs both halves at runtime, which is why it sits at
 * the bottom of the dependency order (`command-ctx.ts` → `registry.ts` → here)
 * rather than beside either of them. Nothing imports it back: `relay.ts`
 * constructs it, and the daemon relay gate and in-process MCP call through it.
 *
 * Two derived surfaces live on it, both of which the pre-POD-311 code kept as
 * hand-mirrored duplicates: {@link IssueCommandDispatcher.dispatch}, the raw
 * relay/MCP pipeline (guard → parse → handle), and
 * {@link IssueCommandDispatcher.asIssueTrpc}, the typed `IssueTrpc` client the
 * in-process MCP tools call.
 */

import { ISSUE_COMMAND_NAMES, type IssueContractName } from '@podium/commands'
import type { IssueProc, IssueTrpc } from '@podium/issue-client'
import { spawnedByParentSessionId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { resolvePrincipalAsync } from '../../command-principal'
import type { Capability } from '../../issue-authz'
import {
  commandAccess,
  type IssueCaller,
  IssueCommandCtx,
  type IssueCommandDeps,
} from './command-ctx'
import { type AnyIssueCommandDef, guardIssueCommand, issueRegistry } from './registry'

/**
 * The in-process command surface derived from the registry: runs one command as
 * `caller` with the full router-equivalent pipeline (guard on the RAW input,
 * zod parse with the SAME schema the router mounts, then the handler), serving
 * the daemon relay gate and the in-process MCP. Replaces IssueCommandService's
 * 60-odd hand-mirrored methods and its Proxy adapters (callerFor/asIssueTrpc).
 */
export class IssueCommandDispatcher {
  constructor(private readonly deps: IssueCommandDeps) {}

  /** Execute one ALREADY-guarded, ALREADY-parsed command (the tRPC path: the
   *  derived middleware guarded, tRPC parsed `def.input`). */
  async run<D extends AnyIssueCommandDef>(
    caller: IssueCaller,
    name: string,
    def: D,
    input: z.infer<D['input']>,
  ): Promise<Awaited<ReturnType<D['handler']>>> {
    const execute = async (): Promise<Awaited<ReturnType<D['handler']>>> =>
      (await def.handler(
        new IssueCommandCtx(this.deps, caller, name, def.target),
        input,
      )) as Awaited<ReturnType<D['handler']>>
    if (def.conflict !== 'exp-rev') return await execute()

    const envelope = (input ?? {}) as { expectedRevision?: number }
    const ref = def.target?.((input ?? {}) as Record<string, unknown>)
    if (ref == null) return await execute()
    // Arbitration needs identity and revision, not a report that enumerates
    // every issue to derive children and joins the target's session history.
    const issue = await this.deps.issues.reports.getMeta(ref)
    if (!issue) return await execute()

    return await this.deps.arbitration.run(
      {
        command: `issues.${name}`,
        issueId: issue.id,
        ...(envelope.expectedRevision === undefined
          ? {}
          : { expectedRevision: envelope.expectedRevision }),
        currentRevision: async () => (await this.deps.issues.reports.getMeta(issue.id))?.revision,
      },
      execute,
    )
  }

  /**
   * The guard's WRITE decision on one existing issue, with no command run
   * (POD-6328). An assistant connection's `reply` acts on its task through the
   * member's own paths (assistant-mcp/steering.ts), which no issue command
   * guards as the connection; this decides that act as what it is, a write to
   * the task by `caller`, with the checks a write command on it gets (for a
   * connection: subtree, home issue, the member's current rights, the current
   * repo allowlist). A target that no longer exists is refused here, since no
   * command will run to answer it.
   */
  async guardWrite(caller: IssueCaller, name: string, target: string): Promise<void> {
    const access = commandAccess(this.deps.issues)
    if (!(await access.has(target))) {
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown issue ${target}` })
    }
    await guardIssueCommand(
      caller,
      access,
      name,
      { kind: 'mutation', action: 'write', target: () => target },
      {},
    )
  }

  /**
   * Run one relayed/MCP command from RAW input: guard, parse, handle — the
   * exact pipeline the derived router applies. Returns undefined for an unknown
   * router/proc so callers can shape their own "no such procedure" reply.
   */
  async dispatch(
    caller: IssueCaller,
    router: string,
    proc: string,
    rawInput: unknown,
  ): Promise<unknown | undefined> {
    if (router === 'repos') {
      if (proc !== 'inferFromPath') return undefined
      const input = z.object({ path: z.string() }).parse(rawInput)
      return { repoPath: (await this.deps.inferRepoFromPath(input.path)) ?? null }
    }
    if (router !== 'issues' || !Object.hasOwn(issueRegistry.defs, proc)) return undefined
    const effectiveCaller: IssueCaller = caller.principal
      ? caller
      : {
          ...caller,
          principal: await resolvePrincipalAsync(caller.capability, {
            parentSessionOf: async (sessionId) =>
              spawnedByParentSessionId((await this.deps.sessionById(sessionId))?.spawnedBy),
          }),
        }
    const def = (issueRegistry.defs as Record<string, AnyIssueCommandDef>)[
      proc
    ] as AnyIssueCommandDef
    return await Promise.resolve().then(async () => {
      await guardIssueCommand(effectiveCaller, commandAccess(this.deps.issues), proc, def, rawInput)
      const input: unknown = def.input.parse(rawInput)
      return await this.run(effectiveCaller, proc, def, input)
    })
  }

  /**
   * IssueTrpc-shaped client (`.<router>.<proc>.mutate|query(input)`) for the
   * in-process MCP / shared issue command table — a plain object built over the
   * registry's key set (typed derivation), not a Proxy: an unknown proc is a
   * compile-time hole, not a runtime maybe.
   */
  asIssueTrpc(capability: Capability, overrideScope?: boolean): IssueTrpc {
    const caller: IssueCaller = {
      capability,
      ...(overrideScope ? { overrideScope } : {}),
    }
    const proc = (router: 'issues' | 'repos', name: string): IssueProc => {
      const call = async (input?: unknown): Promise<unknown> => {
        const result = await this.dispatch(caller, router, name, input)
        if (result === undefined) throw new Error(`no such issue procedure: ${router}.${name}`)
        return result
      }
      return { query: call, mutate: call }
    }
    const issues = Object.fromEntries(
      ISSUE_COMMAND_NAMES.map((name) => [name, proc('issues', name)]),
    ) as Record<IssueContractName, IssueProc>
    // The in-process surface never served the specs router (pspec rides the
    // daemon relay / HTTP only) — keep the historical "no such procedure" throw.
    const specProc = (name: string): IssueProc => {
      const call = (): Promise<unknown> => {
        throw new Error(`no such issue procedure: specs.${name}`)
      }
      return { query: call, mutate: call }
    }
    const specs = Object.fromEntries(
      ['list', 'get', 'create', 'save', 'remove', 'search'].map((n) => [n, specProc(n)]),
    )
    // Like specs, the in-process surface doesn't serve the lock router
    // [spec:SP-85d1] — locks ride the daemon relay / HTTP (podium lock CLI).
    const lockProc = (name: string): IssueProc => {
      const call = (): Promise<unknown> => {
        throw new Error(`no such issue procedure: lock.${name}`)
      }
      return { query: call, mutate: call }
    }
    const lock = Object.fromEntries(
      ['acquire', 'release', 'renew', 'status', 'steal'].map((n) => [n, lockProc(n)]),
    )
    return {
      issues,
      repos: { inferFromPath: proc('repos', 'inferFromPath') },
      specs,
      lock,
    } as IssueTrpc
  }
}
