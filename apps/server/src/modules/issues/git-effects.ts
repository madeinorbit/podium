/**
 * `issues.action`, THE OLD GIT COMMAND, AS AN ADAPTER (POD-6394, POD-8067).
 *
 * Rebase, pull request and merge are machine commands with an effect record each
 * (`issue-git-commands.ts`). The old command (`issues.action`, every transport: the command line,
 * MCP, the agent relay, the phone) creates that record through `sync.submit` as its caller, waits
 * for it to end, and answers `{ ok, output, issue }` as it always did. A refusal of the request
 * (no worktree, not started) is the refusal it always was.
 *
 * Still not ended at the bound: `ok: false`, `waiting: true`, and a sentence that says nothing
 * was done yet and how to cancel (`podium command cancel <id>`); the command line exits 75. The
 * bound is shorter than the record's ten minutes to start, so a caller learns that its machine
 * did not take the command while it can still cancel it.
 */

import { randomUUID } from 'node:crypto'
import type { IssueProjection } from '@podium/model'
import { asMutationId, mintDeviceId } from '@podium/model'
import type { IssueGitCommandResult } from '@podium/protocol/daemon'
import type { RegistryModules } from '../../relay'
import type { EffectRow } from '../../store/effects'
import type { IssueCaller } from './command-ctx'
import { ISSUE_GIT_KIND, type IssueGitAction } from './issue-git-commands'
import { IssueRefusal } from './service/refusal'

export { ISSUE_GIT_KIND, type IssueGitAction } from './issue-git-commands'

/**
 * How long the old command waits for its record to end: longer than a merge takes once its
 * machine has it (a rebase and a merge, each step at most 2 minutes), shorter than the ten
 * minutes a command waits for its machine.
 */
export const ISSUE_GIT_WAIT_MS = 5 * 60 * 1000

/** What the old command answers. */
export interface IssueGitAnswer {
  readonly ok: boolean
  readonly output: string
  readonly issue: IssueProjection
  /** The record had not ended at the bound: it waits for its machine, or still runs there. */
  readonly waiting?: true
  /** The effect record (`podium command show <id>`, `podium command cancel <id>`). */
  readonly recordId: string
}

export interface IssueGitEffectPort {
  /** Run one git action as its machine command's record, as this caller; answer as before. */
  run(caller: IssueCaller, action: IssueGitAction, ref: string): Promise<IssueGitAnswer>
}

/**
 * What a run of the port reads: the request's services (an api process's, or a machine
 * process's modules, which carry the same members).
 */
export interface IssueEffectRunServices {
  readonly effects?: Pick<NonNullable<RegistryModules['effects']>, 'awaitSettled'>
  readonly issues: RegistryModules['issues']
  readonly syncWrite: RegistryModules['syncWrite']
  /** The fleet's machines, for a run that checks machine use (the daemon links: POD-8162). */
  readonly machines: import('../../machine-access').AsyncMachineRowSource &
    Pick<
      import('../machines/service').MachinesService,
      'hasDaemon' | 'onlineMachineIds' | 'machineName'
    >
}

export function issueGitEffectPort(deps: {
  /** The services, read per call (the port is built before they are assembled). */
  modules(): IssueEffectRunServices
}): IssueGitEffectPort {
  return {
    run: async (caller, action, ref) => {
      const modules = deps.modules()
      const effects = modules.effects
      const principal = caller.principal
      if (effects === undefined || principal === undefined) {
        throw new Error(`issues.${action}: the effect path is not wired`)
      }
      const issueId = await modules.issues.reports.resolveRef(ref)
      const id = mintDeviceId('eff_')
      const { reply, cause } = await modules.syncWrite.submitDetailed(
        {
          mutationId: asMutationId(`mut_${action}_${randomUUID()}`),
          command: 'effects.create',
          version: 1,
          input: {
            id,
            kind: ISSUE_GIT_KIND[action],
            target: { kind: 'issue', id: issueId },
            input: {},
          },
          ...(caller.overrideScope === true ? { confirmed: true as const } : {}),
        },
        principal,
        // An agent reaches the issue commands over the daemon relay; a person over
        // tRPC (the apps, the CLI over HTTP, in-process MCP).
        principal.kind === 'agent' ? 'relay' : 'trpc',
      )
      if (reply.outcome !== 'applied') {
        if (cause !== undefined) throw cause
        const message = 'message' in reply.refusal ? reply.refusal.message : undefined
        throw new IssueRefusal(
          typeof message === 'string' && message !== ''
            ? message
            : `issues.${action} was refused (${reply.refusal.kind})`,
        )
      }
      const settled = await effects.awaitSettled(id, ISSUE_GIT_WAIT_MS)
      const machineName = async (row: EffectRow): Promise<string> => {
        if (row.machineId === undefined) return 'its machine'
        return await modules.machines.machineName(row.machineId).catch(() => row.machineId!)
      }
      const answer = await answerOf(action, id, settled, machineName)
      const issue = await modules.issues.gitWorkflow.projectionNow(issueId)
      return { ...answer, issue, recordId: id }
    },
  }
}

const NOTHING_DONE: Readonly<Record<IssueGitAction, string>> = {
  merge: 'Nothing was merged yet.',
  rebase: 'Nothing was rebased yet.',
  pr: 'No pull request was created yet.',
}

/** The old command's `{ ok, output }` for an ended (or still open) record. */
export async function answerOf(
  action: IssueGitAction,
  id: string,
  row: EffectRow | undefined,
  machineName: (row: EffectRow) => Promise<string>,
): Promise<{ ok: boolean; output: string; waiting?: true }> {
  if (row === undefined) return { ok: false, output: `issues.${action}: record ${id} is gone` }
  const result = (row.result ?? {}) as Partial<IssueGitCommandResult>
  const lines = (...parts: (string | undefined)[]) =>
    parts.filter((part): part is string => !!part && part.trim() !== '').join('\n')
  switch (row.status) {
    case 'succeeded':
      return {
        ok: true,
        output:
          lines(result.prUrl, result.alreadyLanded ? 'already landed' : undefined, result.output) ||
          'done',
      }
    case 'pending':
      return {
        ok: false,
        waiting: true,
        output: `Waiting for ${await machineName(row)}; the ${action} is queued until ${
          row.deadlineAt === undefined
            ? 'its machine takes it'
            : new Date(row.deadlineAt).toISOString()
        }. ${NOTHING_DONE[action]} Cancel it with: podium command cancel ${id}`,
      }
    case 'running':
      return {
        ok: false,
        waiting: true,
        output: `The ${action} is running on ${await machineName(row)}${
          row.stage ? ` (${row.stage})` : ''
        }; it can no longer be cancelled. Follow it with: podium command show ${id} --wait`,
      }
    default:
      return {
        ok: false,
        output: lines(row.error?.message ?? `issues.${action} ${row.status}`, result.output),
      }
  }
}
