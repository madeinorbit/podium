/**
 * WHO GETS A GIT LOGIN, FROM WHERE (POD-9341; docs/design/cloud-sandboxes.md 3.8), on the real store
 * and the real vault. The member's machines are played by a fake query service, which is where the
 * daemon's half begins; `tests/e2e/sandbox-git.e2e.test.ts` runs both halves with real git.
 *
 * Every refusal is paired with a grant in the same fixture, so a service that answered nothing would
 * fail.
 */
import { asMachineId, asUserId, type MachineId, type UserId } from '@podium/model'
import type { GitCredentialAsk } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { newCredentialId } from '../../store/credentials'
import { memberFacts } from '../../store/fixtures/test-support'
import { type CapturedLogs, captureLogs } from '../../test-support/capture-logs'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { insertCredentialWithSecret } from '../credentials/vault'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { sandboxGitLinkHandlers } from './link-handlers'
import { MACHINE_LOGINS_SWITCH } from './own-machines'
import { ONLY_A_SANDBOX, type SandboxGitDeps, SandboxGitService } from './service'
import { sandboxGitSetting } from './setting'

const ALICE = asUserId('mem_1AAAAAAAAAAAAAAAAAAAAAAAAAA')
const BOB = asUserId('mem_1BBBBBBBBBBBBBBBBBBBBBBBBBB')
const AT = '2026-12-28T10:00:00.000Z'
/** Obviously fake; each is planted in one source. */
const VAULT_TOKEN = 'ghp_FAKE-planted-vault-token-0001'
const MACHINE_TOKEN = 'ghp_FAKE-planted-machine-token-0002'
const APP_TOKEN = 'ghs_FAKE-planted-app-token-0003'

const SANDBOX = asMachineId('alice-sandbox')
const LAPTOP = asMachineId('alice-laptop')
const BOBS = asMachineId('bob-laptop')
const ask = (host = 'github.com', path = 'acme/project.git'): GitCredentialAsk => ({
  protocol: 'https',
  host,
  path,
})

let store: SessionStore
let logs: CapturedLogs
/** The questions the member's machines got, and what each has to say. */
let asked: { kind: string; machineId: MachineId; request: unknown }[]
let answers: Map<MachineId, () => unknown>

async function member(id: UserId, displayName: string, email: string | null) {
  await memberFacts(store).create({
    id,
    displayName,
    email,
    role: 'member',
    createdAt: AT,
    disabledAt: null,
  })
}

async function machine(id: MachineId, owner: UserId) {
  await store.machines.upsertMachine({
    id,
    name: id,
    hostname: id,
    tokenHash: `${id}-token`,
    ownerUserId: owner,
    assignment: { server: false, agentExecution: true },
  })
}

const sandboxOf = async (id: MachineId, owner: UserId) => {
  await machine(id, owner)
  await store.cloudMachines.insert({
    machineId: id,
    madeForIssueId: null,
    purpose: 'sandbox',
    provider: null,
    size: 'medium',
    createdByUserId: owner,
    createdAt: AT,
  })
}

const allowMachines = async (user: UserId, on: boolean) => await setPreference(user, on)

const service = (over: Partial<SandboxGitDeps> = {}) =>
  new SandboxGitService({
    store,
    queries: {
      ask: (async (kind: { kind: string }, machineId: MachineId, request: unknown) => {
        asked.push({ kind: kind.kind, machineId, request })
        const answer = answers.get(machineId)
        if (!answer) throw new MachineQueryRefused('machine-offline')
        return answer()
      }) as never,
    },
    ...over,
  })

const vaultToken = async (owner: UserId, host = 'github.com', secret = VAULT_TOKEN) =>
  await insertCredentialWithSecret(
    store,
    {
      id: newCredentialId(),
      ownerUserId: owner,
      label: `${owner} token`,
      type: 'git.token',
      identity: { host, username: 'x-access-token' },
    },
    secret,
  )

const trail = async () =>
  (await store.settingsAudit.list()).filter((row) => row.command.startsWith('credentials.'))

async function setPreference(user: UserId, on: boolean): Promise<void> {
  await store.settings.userPreferences.set(user, 'sandboxes.useMachineGitLogins', on, AT)
}

beforeEach(async () => {
  ;[store] = await openWorkspaceStores(['ws_sandbox_git'], { path: ':memory:' })
  logs = captureLogs()
  asked = []
  answers = new Map([[LAPTOP, () => ({ found: true, username: 'alice', password: MACHINE_TOKEN })]])
  await member(ALICE, 'Alice Example', 'alice@example.com')
  await member(BOB, 'Bob', null)
  await sandboxOf(SANDBOX, ALICE)
  await machine(LAPTOP, ALICE)
  await machine(BOBS, BOB)
})
afterEach(async () => {
  logs.restore()
  await store.close()
})

describe('who may ask', () => {
  it('a sandbox gets its member’s login; every other machine is refused', async () => {
    await vaultToken(ALICE)
    expect(await service().credential(SANDBOX, ask())).toEqual({
      ok: true,
      login: { username: 'x-access-token', password: VAULT_TOKEN },
    })
    // Alice's own ordinary machine, another member's, and one nobody knows.
    for (const other of [LAPTOP, BOBS, asMachineId('nobody')]) {
      expect(await service().credential(other, ask())).toEqual({
        ok: false,
        reason: ONLY_A_SANDBOX,
      })
    }
  })

  it('another member’s sandbox gets nothing of Alice’s', async () => {
    await vaultToken(ALICE)
    await allowMachines(ALICE, true)
    const bobs = asMachineId('bob-sandbox')
    await sandboxOf(bobs, BOB)
    expect((await service().credential(bobs, ask())).ok).toBe(false)
    expect(asked.map((question) => question.machineId)).not.toContain(LAPTOP)
    expect((await service().credential(SANDBOX, ask())).ok).toBe(true)
  })

  it('a revoked, a deleted and a disabled member’s sandbox are refused', async () => {
    await vaultToken(ALICE)
    const git = service()
    expect((await git.credential(SANDBOX, ask())).ok).toBe(true)
    await memberFacts(store).disable(ALICE)
    expect(await git.credential(SANDBOX, ask())).toEqual({ ok: false, reason: ONLY_A_SANDBOX })
    await memberFacts(store).enable(ALICE)
    expect((await git.credential(SANDBOX, ask())).ok).toBe(true)
    await store.cloudMachines.setDesired(SANDBOX, 'deleted', 1)
    expect(await git.credential(SANDBOX, ask())).toEqual({ ok: false, reason: ONLY_A_SANDBOX })

    const second = asMachineId('alice-sandbox-2')
    await sandboxOf(second, ALICE)
    expect((await git.credential(second, ask())).ok).toBe(true)
    await store.machines.revokeMachine(second)
    expect(await git.credential(second, ask())).toEqual({ ok: false, reason: ONLY_A_SANDBOX })
  })

  it('a login found while the sandbox was revoked is thrown away', async () => {
    const git = service({
      sources: [
        {
          id: 'slow',
          find: async () => {
            await store.machines.revokeMachine(SANDBOX)
            return { login: { username: 'x', password: VAULT_TOKEN } }
          },
        },
      ],
    })
    expect(await git.credential(SANDBOX, ask())).toEqual({ ok: false, reason: ONLY_A_SANDBOX })
  })
})

describe('the sources, first that has a login wins', () => {
  it('1: the GitHub App, for that one repository, and it falls through when it does not cover it', async () => {
    await vaultToken(ALICE)
    const issued: string[] = []
    const git = service({
      githubInstallation: async (user, repository) => {
        issued.push(`${user} ${repository}`)
        return repository === 'acme/project'
          ? { token: APP_TOKEN, expiresAt: 42 }
          : { refusal: 'Your GitHub account has no access to this repository.' }
      },
    })
    expect(await git.credential(SANDBOX, ask())).toEqual({
      ok: true,
      login: { username: 'x-access-token', password: APP_TOKEN, expiresAt: 42 },
    })
    expect(
      await git.credential(SANDBOX, ask('github.com', 'acme/other.git/info/lfs')),
    ).toMatchObject({
      login: { password: VAULT_TOKEN },
    })
    // Not asked for another host, nor without a repository.
    await git.credential(SANDBOX, ask('gitlab.com'))
    await git.credential(SANDBOX, { protocol: 'https', host: 'github.com' })
    expect(issued).toEqual([`${ALICE} acme/project`, `${ALICE} acme/other`])
  })

  it('2: the vault, only the member’s own token and only for its host', async () => {
    await vaultToken(BOB)
    await vaultToken(ALICE, 'git.example.com')
    expect((await service().credential(SANDBOX, ask())).ok).toBe(false)
    expect(await service().credential(SANDBOX, ask('git.example.com'))).toMatchObject({
      login: { password: VAULT_TOKEN },
    })
  })

  it('3: the member’s own machine, only when they allowed it, and the refusal says where', async () => {
    const refused = await service().credential(SANDBOX, ask())
    expect(refused).toMatchObject({ ok: false })
    expect((refused as { reason: string }).reason).toBe(
      `Podium has no git login for github.com/acme/project. Add a git token for github.com in Settings, Credentials. To use the git login of your own machine, ${MACHINE_LOGINS_SWITCH}.`,
    )
    expect(asked).toEqual([])

    await allowMachines(ALICE, true)
    expect(await service().credential(SANDBOX, ask())).toEqual({
      ok: true,
      login: { username: 'alice', password: MACHINE_TOKEN },
    })
    // Asked of her laptop alone: never of the sandbox itself, nor of Bob's machine.
    expect(asked).toEqual([
      {
        kind: 'git.credential.export',
        machineId: LAPTOP,
        request: { protocol: 'https', host: 'github.com', path: 'acme/project.git' },
      },
    ])
  })

  it('3: a machine is asked only for a git host it is known for', async () => {
    await allowMachines(ALICE, true)
    // A host no repository of hers names: the machine's keychain could hold a bank's password.
    expect((await service().credential(SANDBOX, ask('bank.example.com'))).ok).toBe(false)
    // A repository the sandbox itself registered does not widen that.
    await store.repos.addRepo('/work/bank', SANDBOX, 'https://bank.example.com/a/b.git')
    expect((await service().credential(SANDBOX, ask('bank.example.com'))).ok).toBe(false)
    expect(asked).toEqual([])
    await store.repos.addRepo('/src/tool', LAPTOP, 'git@git.example.com:team/tool.git')
    expect((await service().credential(SANDBOX, ask('git.example.com', 'team/x.git'))).ok).toBe(
      true,
    )
  })

  it('3: a login read while the member took the permission back is not used', async () => {
    await allowMachines(ALICE, true)
    expect((await service().credential(SANDBOX, ask())).ok).toBe(true)
    const answer = answers.get(LAPTOP)
    let taken: Promise<void> | undefined
    answers.set(LAPTOP, () => {
      taken = allowMachines(ALICE, false)
      return taken.then(() => answer?.())
    })
    expect((await service().credential(SANDBOX, ask())).ok).toBe(false)
  })

  it('a source that breaks is logged by class and the next one answers', async () => {
    await vaultToken(ALICE)
    const git = service({
      githubInstallation: async () => {
        throw new TypeError(`fetch failed for ${APP_TOKEN}`)
      },
    })
    expect((await git.credential(SANDBOX, ask())).ok).toBe(true)
    expect(logs.at('warn').map((record) => record.msg)).toContain('a git login source failed')
    expect(logs.text()).not.toContain(APP_TOKEN)
  })
})

describe('the trail and the link', () => {
  it('records each grant and refusal, and no row, log or trail holds a login', async () => {
    await vaultToken(ALICE)
    await allowMachines(ALICE, true)
    const git = service()
    await git.credential(SANDBOX, ask())
    await git.credential(LAPTOP, ask())
    await git.credential(SANDBOX, ask('gitlab.com'))
    const rows = await trail()
    expect(
      rows.map((row) => [row.command, row.outcome, (row.detail as { detail?: string }).detail]),
    ).toEqual([
      ['credentials.deliver', 'applied', 'git github.com/acme/project from vault'],
      ['credentials.refuse', 'refused', 'git github.com/acme/project: not a sandbox'],
      ['credentials.deliver', 'applied', `git gitlab.com/acme/project from machine (${LAPTOP})`],
    ])
    for (const planted of [VAULT_TOKEN, MACHINE_TOKEN]) {
      expect(JSON.stringify(rows)).not.toContain(planted)
      expect(logs.text()).not.toContain(planted)
    }
  })

  it('answers on the link, and a login the link may not carry becomes a sentence', async () => {
    await vaultToken(ALICE)
    const sent: { type: string; password?: string; reason?: string }[] = []
    const port = sandboxGitLinkHandlers({
      git: service(),
      toMachine: async (_machineId, message) => {
        const frame = message as (typeof sent)[number]
        if (unsafe && frame.password) throw new Error('refusing to send')
        sent.push(frame)
      },
    })
    let unsafe = false
    const request = { type: 'gitCredentialRequest', requestId: 'r1', ask: ask() } as const
    await port.onCredentialRequest(SANDBOX, request)
    unsafe = true
    await port.onCredentialRequest(SANDBOX, request)
    expect(sent).toEqual([
      {
        type: 'gitCredential',
        requestId: 'r1',
        ok: true,
        username: 'x-access-token',
        password: VAULT_TOKEN,
      },
      {
        type: 'gitCredential',
        requestId: 'r1',
        ok: false,
        reason: 'Podium sends a git login only over an encrypted connection.',
      },
    ])
    expect(logs.text()).not.toContain(VAULT_TOKEN)
  })

  it('the setting exists for a sandbox alone', async () => {
    expect(await sandboxGitSetting.read(store, SANDBOX)).toEqual({
      revision: 1,
      value: { helper: true },
    })
    expect(await sandboxGitSetting.read(store, LAPTOP)).toBeUndefined()
  })
})

describe('the commit identity', () => {
  it('is her machine’s git identity when one is online, else her account; nobody else’s', async () => {
    const git = service()
    answers.set(LAPTOP, () => ({ name: 'Alice at work', email: 'alice@work.example.com' }))
    expect(await git.identity(SANDBOX)).toEqual({
      name: 'Alice at work',
      email: 'alice@work.example.com',
      source: 'machine',
    })
    answers.clear()
    expect(await git.identity(SANDBOX)).toEqual({
      name: 'Alice Example',
      email: 'alice@example.com',
      source: 'account',
    })
    expect(await git.identity(LAPTOP)).toBeUndefined()
    const bobs = asMachineId('bob-sandbox')
    await sandboxOf(bobs, BOB)
    // An address nobody can own, so his commits are never someone else's.
    expect((await git.identity(bobs))?.email).toBe(`${BOB}@podium.invalid`)
  })
})
