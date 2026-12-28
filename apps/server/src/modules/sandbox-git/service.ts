/**
 * GIT LOGINS AND THE COMMIT IDENTITY OF A CLOUD SANDBOX (POD-9341; docs/design/cloud-sandboxes.md
 * 3.8 and 6). Asked by the sandbox's daemon over its link (`link-handlers.ts`).
 *
 * WHO ASKS is the link's machine, never a field: it must have a `cloud_machines` row that is not
 * being deleted, must not be revoked, and its custodian must be an active member. That member is
 * the only person whose sources are read. The same is read again after a source answered, so a
 * login found while the sandbox was revoked is thrown away.
 *
 * NOTHING IS KEPT: no cache, no row, no log line holds a login. Each grant and each refusal is a
 * credential event that names the source and the repository.
 */
import { createLogger, type Logger } from '@podium/logger'
import type { MachineId, UserId } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { type GitCredentialAsk, GitIdentityLine } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { recordCredentialEvent } from '../credentials/events'
import type { MachineQueryService } from '../machine-queries/service'
import { type GithubInstallationIssue, githubAppSource } from './github-app'
import { machineSource, ownMachines } from './own-machines'
import {
  type GitLogin,
  type GitLoginQuestion,
  type GitLoginSource,
  type GitSourceAnswer,
  repositoryOfPath,
} from './source'
import { vaultSource } from './vault'

/** All sources together answer within this; the daemon and git wait a little longer. */
export const GIT_CREDENTIAL_ANSWER_MS = 30_000

export const ONLY_A_SANDBOX = 'Podium gives git logins only to cloud sandboxes.'

export type GitLoginAnswer =
  | { readonly ok: true; readonly login: GitLogin }
  | { readonly ok: false; readonly reason: string }

export interface GitIdentity {
  readonly name: string
  readonly email: string
  readonly source: 'machine' | 'account'
}

export interface SandboxGitDeps {
  readonly store: SessionStore
  readonly queries: Pick<MachineQueryService, 'ask'>
  /** The workspace's GitHub App, on the hosted edition. */
  readonly githubInstallation?: GithubInstallationIssue | undefined
  readonly now?: () => number
  readonly log?: Pick<Logger, 'warn'>
  /** Tests: other sources. */
  readonly sources?: readonly GitLoginSource[]
}

export class SandboxGitService {
  private readonly sources: readonly GitLoginSource[]
  private readonly log: Pick<Logger, 'warn'>

  constructor(private readonly deps: SandboxGitDeps) {
    this.log = deps.log ?? createLogger('server:sandbox-git')
    this.sources = deps.sources ?? [
      ...(deps.githubInstallation ? [githubAppSource(deps.githubInstallation)] : []),
      vaultSource(deps.store, deps.now ?? Date.now),
      machineSource({ store: deps.store, queries: deps.queries }),
    ]
  }

  /** The member whose live sandbox `machineId` is; undefined for every other machine. */
  private async memberOf(machineId: MachineId): Promise<UserId | undefined> {
    const { store } = this.deps
    const [cloud, machine, owner] = await Promise.all([
      store.cloudMachines.get(machineId),
      store.machines.getMachine(machineId),
      store.machines.custodian(machineId),
    ])
    if (cloud === undefined || cloud.powerDesired === 'deleted') return undefined
    if (machine === undefined || machine.revokedAt || owner === null) return undefined
    const member = await store.users.get(owner)
    // A removed or disabled member reads undefined; Podium support holds no logins here.
    return member === undefined || member.role === 'support' ? undefined : owner
  }

  async credential(machineId: MachineId, ask: GitCredentialAsk): Promise<GitLoginAnswer> {
    const host = ask.host.toLowerCase()
    const path = ask.path?.replace(/^\/+/, '') || undefined
    const repository = repositoryOfPath(path)
    const about = `${host}${repository ? `/${repository}` : ''}`.slice(0, 200)
    const userId = await this.memberOf(machineId)
    if (userId === undefined) {
      await this.record(machineId, 'refuse', null, `git ${about}: not a sandbox`)
      return { ok: false, reason: ONLY_A_SANDBOX }
    }
    const question: GitLoginQuestion = {
      userId,
      host,
      path,
      repository,
      signal: AbortSignal.timeout(GIT_CREDENTIAL_ANSWER_MS),
    }
    const hints: string[] = []
    for (const source of this.sources) {
      if (question.signal.aborted) break
      let answer: GitSourceAnswer
      try {
        answer = await source.find(question)
      } catch (error) {
        // The error's class only: a provider's words could repeat what it was sent.
        this.log.warn('a git login source failed', {
          machineId,
          source: source.id,
          error: error instanceof Error ? error.name : typeof error,
        })
        continue
      }
      if ('none' in answer) {
        if (answer.hint) hints.push(answer.hint)
        continue
      }
      if ((await this.memberOf(machineId)) !== userId) {
        await this.record(machineId, 'refuse', userId, `git ${about}: the sandbox ended`)
        return { ok: false, reason: ONLY_A_SANDBOX }
      }
      await recordCredentialEvent(this.deps.store, {
        kind: 'deliver',
        credentialId: answer.credentialId ?? null,
        actorUserId: userId,
        machineId,
        detail: `git ${about} from ${source.id}${answer.from ? ` (${answer.from})` : ''}`,
      })
      return { ok: true, login: answer.login }
    }
    await this.record(machineId, 'refuse', userId, `git ${about}: no source has a login`)
    return {
      ok: false,
      reason: [
        `Podium has no git login for ${about}.`,
        `Add a git token for ${host} in Settings, Credentials.`,
        ...hints,
      ]
        .join(' ')
        .slice(0, 2000),
    }
  }

  /** `userId` null: the machine is nobody's sandbox, so its custodian (if any) did not act. */
  private async record(
    machineId: MachineId,
    kind: 'refuse',
    userId: UserId | null,
    detail: string,
  ): Promise<void> {
    await recordCredentialEvent(this.deps.store, {
      kind,
      credentialId: null,
      actorUserId: userId ?? { system: 'sandbox-git' },
      machineId,
      detail,
    })
  }

  /**
   * Who the commits in this sandbox are by: the git identity of one of the member's own machines
   * (the last seen that has a whole one), else their account's name and address. A member with no
   * address gets one that can belong to nobody.
   */
  async identity(machineId: MachineId): Promise<GitIdentity | undefined> {
    const userId = await this.memberOf(machineId)
    if (userId === undefined) return undefined
    const { store, queries } = this.deps
    const machines = (await ownMachines(store, userId)).slice(0, 5)
    const answers = await Promise.allSettled(
      machines.map(async ({ id }) => await queries.ask(MACHINE_QUERY_KINDS.gitIdentity, id, {})),
    )
    for (const answer of answers) {
      if (answer.status !== 'fulfilled') continue
      const { name, email } = answer.value
      if (name && email) return { name, email, source: 'machine' }
    }
    const member = await store.users.get(userId)
    if (member === undefined) return undefined
    return {
      name: identityLine(member.displayName) ?? 'Podium member',
      email:
        identityLine(member.email ?? '') ?? `${userId.replace(/[^\w.-]/g, '-')}@podium.invalid`,
      source: 'account',
    }
  }
}

/** A value git takes as a name or an address, or undefined when nothing is left of it. */
function identityLine(raw: string): string | undefined {
  const line = raw
    .replace(/[\p{Cc}<>]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320)
  return GitIdentityLine.safeParse(line).success ? line : undefined
}
