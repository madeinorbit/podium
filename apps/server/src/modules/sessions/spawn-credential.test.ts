/**
 * THE CREDENTIAL A LAUNCH RUNS ON, observed on the spawn frame the daemon
 * receives (credential management §9; epic plan Task 3).
 *
 * Both spawn sites go through the resolver: a fresh create and a wake. These
 * tests read the real control frames through the production registry, so a
 * spawn site that skipped the resolver, or fell back to another login after a
 * refusal, shows up here. Planted secrets are obviously fake.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { harnessTerminalDriverId } from '@podium/harness'
import { harnessAccepts, ISSUE_SYSTEM_POINTER } from '@podium/harness/metadata'
import {
  type AgentKind,
  asAccountId,
  asMachineId,
  asThreadId,
  asUserId,
  CREDENTIAL_TYPES,
  type CredentialId,
  type CredentialTypeId,
  firstAdminMemberId,
  HarnessAgent,
  type SessionId,
  type UserId,
} from '@podium/model'
import { CAP_MACHINE_COMMANDS_V1, type ControlMessage } from '@podium/protocol/daemon'
import { openDatabase } from '@podium/runtime/sqlite'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type DaemonLink, daemonLinkFactsOf } from '../../gateway/daemon-link-kind'
import { failureNoticeId, spawnPromptMessageId } from '../../message-ids'
import { withPlainCommand } from '../../plain-command-scope'
import { SessionRegistry } from '../../relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { resolveTrustedProxyHops } from '../../server'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { fixtureInventory } from '../../test-support/daemon-inventory'
import {
  answerHeldAsSurvivors,
  attachHostDaemon,
  grantMachineUse,
} from '../../test-support/host-daemon'
import { seedLegacyKeyCredential } from '../../test-support/legacy-key-credential'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { openParkCommands } from '../../test-support/park-commands'
import { seedMessage } from '../../test-support/seed-message'
import { seedRows } from '../../test-support/seed-rows'
import { deliverCommandsSent } from '../../test-support/session-deliver'
import {
  completeRun,
  endFirstStart,
  nextRunCommand,
  type ProcessStartFrame,
  runCommandsSent,
  runEnded,
  runStarted,
  started,
} from '../../test-support/session-run'
import { ACCESS_REFUSAL_MESSAGES, resolveSessionAccess } from '../credentials/access'
import type { ChatgptTokenSet } from '../credentials/chatgpt-plan/openai'
import { CREDENTIAL_COMMANDS_TRPC } from '../credentials/commands'
import { DurableStops } from '../credentials/durable-stops'
import { recordCredentialEvent } from '../credentials/events'
import { CREDENTIAL_RESOURCE_KIND, mayUse } from '../credentials/may-use'
import { sealCredentialSecret } from '../credentials/vault'
import { createJobKinds } from '../jobs/kinds'
import { JobRunner } from '../jobs/runner'
import { getMachineCommand } from '../machine-commands'
import { memberAccessFollowUp } from '../members/access-follow-up-job'
import { CredentialRefusal } from './launch-config'

const registries: SessionRegistry[] = []
const dirs: string[] = []

/** Registry fixtures have no server job loop: drain the access change's real durable job. */
async function drainMemberAccess(reg: SessionRegistry): Promise<void> {
  const store = reg.sessionStore
  const kinds = createJobKinds()
  kinds.define(memberAccessFollowUp)
  const runner = new JobRunner({
    database: store.database,
    kinds,
    // A background worker's lane: no modules, no machine link (POD-7880).
    lane: 'worker',
  })
  try {
    for (const row of await store.database.jobs.ofKind(
      store.workspaceId,
      memberAccessFollowUp.kind,
    )) {
      expect((await runner.runNow(row.kind, row.workspaceId, row.key))?.outcome).toBe('done')
    }
  } finally {
    await runner.close(0)
  }
}
/**
 * End the saved access stops (POD-7880) of `sessionId` that the host's fake daemon was handed, as
 * a daemon reports a process it stopped. The fake runs only `session.run` commands itself.
 */
async function endStopsAsDaemon(
  reg: SessionRegistry,
  daemon: readonly ControlMessage[],
  sessionId: SessionId,
  state: 'succeeded' | 'cancelled' = 'succeeded',
): Promise<number> {
  let ended = 0
  for (const m of daemon) {
    if (m.type !== 'machineCommand' || m.kind !== 'session.park') continue
    if (m.partition !== `session:${sessionId}`) continue
    if (!(m.body as { stop?: unknown }).stop) continue
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'machineCommandResult', {
      epoch: m.epoch,
      id: m.id,
      state,
      ...(state === 'succeeded' ? { result: { wasRunning: true } } : {}),
    } as never)
    ended++
  }
  return ended
}

afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type SpawnFrame = ProcessStartFrame
const spawns = (daemon: ControlMessage[]) =>
  daemon.filter((m): m is SpawnFrame => m.type === 'spawn')

/**
 * The secret a spawn frame delivers, as `{ variable: secret }` (epic Task 5):
 * it rides `access`, and the frame's plain `env` never holds a credential.
 */
function delivered(frame: SpawnFrame | undefined): Record<string, string> | undefined {
  expect(frame?.env).toBeUndefined()
  const delivery = frame?.access?.delivery
  return delivery?.kind === 'env' ? { [delivery.variable]: delivery.secret } : undefined
}

const AT = '2026-11-13T00:00:00.000Z'
const FAKE_A = 'sk-FAKE-credential-a-0001'
const FAKE_B = 'sk-FAKE-credential-b-0002'

async function credential(
  store: SessionStore,
  i: { type: string; secret?: string; owner?: UserId; legacyKey?: string; fingerprint?: string },
): Promise<CredentialId> {
  const record = await store.credentials.insert({
    ownerUserId: i.owner ?? (await firstAdminMemberId(store)),
    label: i.legacyKey ?? i.type,
    type: i.type,
    ...(i.legacyKey ? { legacyKey: i.legacyKey } : {}),
    ...(i.fingerprint ? { identity: { fingerprint: i.fingerprint } } : {}),
  })
  if (i.secret !== undefined) {
    expect(await sealCredentialSecret(store, record, i.secret, 0)).toBe(1)
  }
  return record.id
}

async function setDefault(store: SessionStore, harness: AgentKind, id: CredentialId) {
  const owner = await firstAdminMemberId(store)
  const current = (await store.settings.getSettingsFor(owner)).credentialDefaults
  // A setting the test sets up, not a write path under test: below the change
  // log, which a registry attaches (POD-6920).
  await seedRows(store, async () => {
    await store.settings.userPreferences.set(
      owner,
      'credentialDefaults',
      { ...current, [harness]: id },
      AT,
    )
  })
}

/** The pre-credential coding role, as settings written before this epic hold it. */
async function setLegacyRole(store: SessionStore, accountId: string) {
  const settings = await store.settings.getSettings()
  await seedRows(store, async () => {
    await store.settings.setSettings({
      ...settings,
      roles: {
        ...settings.roles,
        coding: { ...settings.roles.coding, accountId: asAccountId(accountId) },
      },
    })
  })
}

/** The host reports these harness logins (the default home). */
async function reportLogins(
  store: SessionStore,
  logins: { kind: AgentKind; fingerprint: string }[],
) {
  // The attached daemon's inventory (every harness installed), with these logins' identities:
  // the saved inventory is what a start checks the harness against (fa669d2898).
  await store.machines.setMachineInventory(
    store.hostMachine!.id,
    JSON.stringify(
      fixtureInventory({
        agents: fixtureInventory().agents.map((agent) => {
          const login = logins.find((l) => l.kind === agent.kind)
          return login
            ? {
                ...agent,
                login: { state: 'in' as const, identity: { fingerprint: login.fingerprint } },
              }
            : agent
        }),
      }),
    ),
  )
}

async function makeRegistry(
  store: SessionStore,
  host: { caps?: readonly string[]; link?: DaemonLink; runSessionRuns?: false } = {},
): Promise<{ reg: SessionRegistry; daemon: ControlMessage[] }> {
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const daemon: ControlMessage[] = []
  await attachHostDaemon(reg, (m) => daemon.push(m), host)
  return { reg, daemon }
}

/** A daemon on another computer over plain ws, as the server judges it. */
const PLAIN_LINK: DaemonLink = {
  url: 'http://server.invalid/daemon',
  hasProxyHeaders: false,
  clientAddress: '203.0.113.7',
  trustedProxyHops: 0,
}

const RESUME = {
  'claude-code': { kind: 'claude-session', value: 'conv-1' },
  codex: { kind: 'codex-thread', value: 't1' },
} as const

/** A session bound and then hibernated: ready for a wake. */
/** `played`: the frames of a daemon the test plays itself (`runSessionRuns: false`). */
async function hibernated(
  reg: SessionRegistry,
  agentKind: 'claude-code' | 'codex',
  played?: ControlMessage[],
): Promise<SessionId> {
  const { sessionId } = await reg.modules.issueSessionLifecycle.resumeSession({
    agentKind,
    cwd: '/proj',
    resume: RESUME[agentKind],
    conversationId: 'c1',
  })
  // A played daemon runs no commands: its first start is answered by hand below.
  if (played) await nextRunCommand(played, sessionId)
  else await runStarted(reg, sessionId)
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: agentKind === 'codex' ? 'codex' : 'claude',
    cwd: '/proj',
    agentKind,
    geometry: { cols: 80, rows: 24 },
  })
  // The first start ends once the session is bound (POD-7758).
  if (played) await endFirstStart(reg, reg.sessionStore.hostMachine!.id, played, sessionId)
  else await runEnded(reg, sessionId)
  expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
  return sessionId
}

async function wake(reg: SessionRegistry, daemon: ControlMessage[], sessionId: SessionId) {
  const before = spawns(daemon).length
  const result = await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })
  await runStarted(reg, sessionId)
  return { result, frames: spawns(daemon).slice(before) }
}

describe('a new session', () => {
  it('a sign-in pane names the home its login goes into, and nothing secret (Task 9)', async () => {
    const store = await openTestStore(':memory:')
    const { reg, daemon } = await makeRegistry(store)
    const credentialId = 'cred_00000000-0000-4000-8000-0000000000c1' as CredentialId
    const open = vi.spyOn(store.vault, 'open')
    const spawned = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
      loginHarness: 'claude-code',
      loginHome: { credentialId, homeId: `${credentialId}:claude-code` },
    })
    await runStarted(reg, spawned.sessionId)
    // Started by its run command (POD-7758): no secret is asked for, none is sent.
    expect(runCommandsSent(daemon, spawned.sessionId)).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()
    const frame = spawns(daemon).at(-1)
    expect(frame?.loginHarness).toBe('claude-code')
    expect(frame?.access).toEqual({
      credentialId,
      delivery: { kind: 'home', homeId: `${credentialId}:claude-code` },
    })
    // The pane runs on no credential: it is how one comes into being.
    expect((await store.sessions.getSession(spawned.sessionId))?.credentialId).toBeFalsy()
  })

  it('a sign-in home without a sign-in harness is refused', async () => {
    const store = await openTestStore(':memory:')
    const { reg } = await makeRegistry(store)
    const credentialId = 'cred_00000000-0000-4000-8000-0000000000c2' as CredentialId
    await expect(
      reg.modules.sessions.createSession({
        agentKind: 'shell',
        cwd: '/p',
        loginHome: { credentialId, homeId: `${credentialId}:claude-code` },
      }),
    ).rejects.toThrow(/sign-in pane/)
  })

  it('runs on the default for its harness, delivered as the declared variable', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(store, 'claude-code', id)
    const { reg, daemon } = await makeRegistry(store)
    const spawned = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await runStarted(reg, spawned.sessionId)
    expect(spawned.credentialId).toBe(id)
    expect(delivered(spawns(daemon).at(-1))).toEqual({ ANTHROPIC_API_KEY: FAKE_A })
    expect((await store.sessions.getSession(spawned.sessionId))?.credentialId).toBe(id)
  })

  // Acceptance 8: named beats default beats none.
  // POD-8457, acceptance 6: no audit row holds a secret value or the text of a prompt.
  it('writes the trail without the secret or the prompt it started with', async () => {
    const SECRET_CANARY = 'sk-FAKE-audit-canary-secret-7f3a'
    const PROMPT_CANARY = 'audit canary prompt 91c2: please read the payroll file'
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: SECRET_CANARY })
    await setDefault(store, 'claude-code', id)
    const { reg, daemon } = await makeRegistry(store)
    const spawned = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
      initialPrompt: PROMPT_CANARY,
    })
    await runStarted(reg, spawned.sessionId)
    // The secret canary really went where a leak would come from.
    expect(delivered(spawns(daemon).at(-1))).toEqual({ ANTHROPIC_API_KEY: SECRET_CANARY })
    const owner = await firstAdminMemberId(store)
    for (const kind of ['add', 'share', 'unshare', 'remove'] as const)
      await recordCredentialEvent(store, { kind, credentialId: id, actorUserId: owner })
    const rows = await store.settingsAudit.list(10_000)
    expect(rows.map((row) => row.command)).toEqual(
      expect.arrayContaining(['credentials.use', 'credentials.deliver', 'credentials.add']),
    )
    const trail = JSON.stringify(rows)
    expect(trail).not.toContain(SECRET_CANARY)
    expect(trail).not.toContain(PROMPT_CANARY)
    expect(trail).not.toContain('payroll')
  })

  it('takes the credential the launch names over the default', async () => {
    const store = await openTestStore(':memory:')
    const a = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    const b = await credential(store, { type: 'anthropic.api-key', secret: FAKE_B })
    await setDefault(store, 'claude-code', a)
    const { reg, daemon } = await makeRegistry(store)
    const spawned = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
      credentialId: b,
    })
    await runStarted(reg, spawned.sessionId)
    expect(spawned.credentialId).toBe(b)
    expect(delivered(spawns(daemon).at(-1))).toEqual({ ANTHROPIC_API_KEY: FAKE_B })
  })

  it('takes "none" named at launch over the default', async () => {
    const store = await openTestStore(':memory:')
    const a = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(store, 'claude-code', a)
    const { reg, daemon } = await makeRegistry(store)
    const spawned = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
      credentialId: null,
    })
    await runStarted(reg, spawned.sessionId)
    expect(spawned.credentialId).toBeNull()
    expect(Object.hasOwn(spawns(daemon).at(-1) ?? {}, 'access')).toBe(false)
    expect(delivered(spawns(daemon).at(-1))).toBeUndefined()
  })

  it('runs on no credential when neither is set: no access field', async () => {
    const store = await openTestStore(':memory:')
    const { reg, daemon } = await makeRegistry(store)
    const spawned = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await runStarted(reg, spawned.sessionId)
    expect(spawned.credentialId).toBeNull()
    expect(Object.hasOwn(spawns(daemon).at(-1) ?? {}, 'access')).toBe(false)
    expect(delivered(spawns(daemon).at(-1))).toBeUndefined()
  })

  it('never gives a shell pane a credential', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(store, 'claude-code', id)
    const { reg, daemon } = await makeRegistry(store)
    await started(reg, reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/p' }))
    const frame = spawns(daemon).at(-1)
    expect(frame?.agentKind).toBe('shell')
    expect(JSON.stringify(daemon)).not.toContain(FAKE_A)
  })
})

/** A ChatGPT plan's sealed token set around `accessToken`, with two hours left. */
function planTokenSet(accessToken: string): string {
  const set: ChatgptTokenSet = {
    seq: 1,
    clientId: 'oaiapp_FAKE_client',
    accessToken,
    refreshToken: 'rt.FAKE-refresh',
    idToken: 'FAKE.id.token',
    // Two hours left: no renewal is needed for a session start.
    expiresAt: Date.now() + 2 * 3600_000,
    scopes: ['chatgpt.tokens.use.direct'],
    savedAt: Date.now(),
  }
  return JSON.stringify(set)
}

describe('a ChatGPT plan signed in to Podium (epic Task 15, acceptance 2)', () => {
  /** Obviously fake: the access token inside the sealed token set. */
  const PLAN_TOKEN = 'tok-FAKE-plan-launch-access-0015'

  async function planCredential(store: SessionStore): Promise<CredentialId> {
    return await credential(store, {
      type: 'openai.chatgpt-plan',
      secret: planTokenSet(PLAN_TOKEN),
    })
  }

  it('a launch naming the plan and no driver runs on the Codex server driver, with the token', async () => {
    const store = await openTestStore(':memory:')
    const id = await planCredential(store)
    const { reg, daemon } = await makeRegistry(store)
    const spawned = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/p',
      credentialId: id,
    })
    await runStarted(reg, spawned.sessionId)
    const frame = spawns(daemon).at(-1)
    expect(frame?.requestedDriverId).toBe('codex-app-server')
    // The keeper's access token, not the sealed token set.
    expect(delivered(frame)).toEqual({ ACCESS_TOKEN: PLAN_TOKEN })
    expect((await store.sessions.getSession(spawned.sessionId))?.requestedDriverId).toBe(
      'codex-app-server',
    )
  })

  it('the plan on the Codex terminal driver is refused with wrong-type; nothing is sent', async () => {
    const store = await openTestStore(':memory:')
    const id = await planCredential(store)
    const { reg, daemon } = await makeRegistry(store)
    const terminal = harnessTerminalDriverId('codex')
    expect(terminal).toBeDefined()
    const refused = await reg.modules.sessions
      .createSession({
        agentKind: 'codex',
        cwd: '/p',
        credentialId: id,
        ...(terminal ? { requestedDriverId: terminal } : {}),
      })
      .catch((err: unknown) => err)
    expect(refused).toBeInstanceOf(CredentialRefusal)
    expect(refused).toMatchObject({ refusal: 'wrong-type' })
    expect(spawns(daemon)).toEqual([])
    expect(JSON.stringify(daemon)).not.toContain(PLAN_TOKEN)
  })
})

describe('refusals send nothing (no fallback)', () => {
  // Acceptance 5.
  it('a credential in attention: no spawn message at all, and a refuse event', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await store.credentials.setStatus(id, 'attention', 'expired')
    await setDefault(store, 'claude-code', id)
    const { reg, daemon } = await makeRegistry(store)
    const sessionsBefore = (await store.sessions.loadSessions()).length
    const launch = reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/p' })
    await expect(launch).rejects.toBeInstanceOf(CredentialRefusal)
    await expect(launch).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['needs-attention'])
    expect(spawns(daemon)).toEqual([])
    expect((await store.sessions.loadSessions()).length).toBe(sessionsBefore)
    const refused = (await store.settingsAudit.list(100)).filter(
      (row) => row.command === 'credentials.refuse',
    )
    expect(refused).toEqual([
      expect.objectContaining({
        detail: expect.objectContaining({ credentialId: id, detail: 'needs-attention' }),
      }),
    ])
  })

  it('a secret the vault cannot hand over refuses with needs-attention, nothing sent', async () => {
    const store = await openTestStore(':memory:')
    // Healthy by its record, but no secret was ever stored.
    const id = await credential(store, { type: 'anthropic.api-key' })
    await setDefault(store, 'claude-code', id)
    const { reg, daemon } = await makeRegistry(store)
    await expect(
      reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/p' }),
    ).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['needs-attention'])
    expect(spawns(daemon)).toEqual([])
  })

  it('a named credential the harness cannot take: wrong-type, nothing sent', async () => {
    const store = await openTestStore(':memory:')
    const key = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    const { reg, daemon } = await makeRegistry(store)
    await expect(
      reg.modules.sessions.createSession({ agentKind: 'codex', cwd: '/p', credentialId: key }),
    ).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['wrong-type'])
    expect(spawns(daemon)).toEqual([])
  })

  it('a default the harness cannot take: wrong-type, nothing sent', async () => {
    const store = await openTestStore(':memory:')
    const key = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(store, 'codex', key)
    const { reg, daemon } = await makeRegistry(store)
    await expect(
      reg.modules.sessions.createSession({ agentKind: 'codex', cwd: '/p' }),
    ).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['wrong-type'])
    expect(spawns(daemon)).toEqual([])
  })

  it('a role still naming a stored key that no longer exists: not-found, nothing sent', async () => {
    const store = await openTestStore(':memory:')
    await setLegacyRole(store, 'managed:openai')
    const { reg, daemon } = await makeRegistry(store)
    await expect(
      reg.modules.sessions.createSession({ agentKind: 'codex', cwd: '/p' }),
    ).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['not-found'])
    expect(spawns(daemon)).toEqual([])
  })

  // Acceptance 7.
  it('no credential: the custodian gets the default home, anyone else is refused', async () => {
    const store = await openTestStore(':memory:')
    const bob = asUserId('user:spawn-credential-bob')
    await memberFacts(store).create(
      { id: bob, displayName: 'Bob', email: null, role: 'member', createdAt: AT, disabledAt: null },
      'not-a-real-hash',
    )
    const { reg, daemon } = await makeRegistry(store)
    // The host's custodian is the first admin (setup enrollment's row).
    const own = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
      ownerUserId: await firstAdminMemberId(store),
    })
    await runStarted(reg, own.sessionId)
    expect(own.credentialId).toBeNull()
    const sent = spawns(daemon).length
    const theirs = reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
      ownerUserId: bob,
    })
    await expect(theirs).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['own-credential-required'])
    expect(spawns(daemon).length).toBe(sent)
  })
})

describe('a wake', () => {
  // Acceptance 4.
  it('revives on the credential stored on the session after the default changed', async () => {
    const store = await openTestStore(':memory:')
    const a = await credential(store, { type: 'openai.api-key', secret: FAKE_A })
    const b = await credential(store, { type: 'openai.api-key', secret: FAKE_B })
    await setDefault(store, 'codex', a)
    const { reg, daemon } = await makeRegistry(store)
    const sessionId = await hibernated(reg, 'codex')
    await setDefault(store, 'codex', b)
    const { result, frames } = await wake(reg, daemon, sessionId)
    expect(result).toMatchObject({ ok: true })
    expect(frames).toHaveLength(1)
    expect(delivered(frames[0])).toEqual({ OPENAI_API_KEY: FAKE_A })
    // Acceptance 3 of POD-7680: the secret and the instructions reach the process start only by
    // the daemon's server call; the stored run command holds neither, before or after its end.
    const instructions = (frames[0] as { instructions?: { content: string }[] }).instructions ?? []
    expect(instructions.some((entry) => entry.content.includes(ISSUE_SYSTEM_POINTER))).toBe(true)
    const run = await reg.modules.sessions.sessionRun.newestRun(sessionId)
    const row = await store.machineCommands.get(run!.id)
    const stored = `${row?.bodyJson ?? ''}${row?.resultJson ?? ''}`
    expect(stored).not.toContain(FAKE_A)
    expect(stored).not.toContain(FAKE_B)
    expect(stored).not.toContain(ISSUE_SYSTEM_POINTER)
  })

  it('a credential removed while the session slept stops the wake, with the reason', async () => {
    const store = await openTestStore(':memory:')
    const a = await credential(store, { type: 'openai.api-key', secret: FAKE_A })
    await setDefault(store, 'codex', a)
    const { reg, daemon } = await makeRegistry(store)
    const sessionId = await hibernated(reg, 'codex')
    await store.credentials.remove(a)
    const { result, frames } = await wake(reg, daemon, sessionId)
    expect(result).toEqual({ ok: false, reason: ACCESS_REFUSAL_MESSAGES.revoked })
    expect(frames).toEqual([])
  })

  // POD-7680: the hand-over decides from the data of its moment, and so does the start material.
  it('a credential removed before the hand-over ends the run there, and nothing reaches the machine', async () => {
    const store = await openTestStore(':memory:')
    const a = await credential(store, { type: 'openai.api-key', secret: FAKE_A })
    await setDefault(store, 'codex', a)
    const { reg, daemon } = await makeRegistry(store, { runSessionRuns: false })
    const sessionId = await hibernated(reg, 'codex', daemon)
    const machineId = store.hostMachine!.id
    reg.gateway.detachDaemon(machineId)
    const answer = await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })
    expect(answer).toMatchObject({ ok: true, requested: true, offline: true })
    await store.credentials.remove(a)
    daemon.length = 0
    await attachHostDaemon(reg, (m) => daemon.push(m), { runSessionRuns: false })

    await vi.waitFor(async () =>
      expect(await getMachineCommand(store, answer.commandId!)).toMatchObject({
        state: 'failed',
        reason: ACCESS_REFUSAL_MESSAGES.revoked,
      }),
    )
    expect(runCommandsSent(daemon, sessionId)).toEqual([])
    expect(JSON.stringify(daemon)).not.toContain(FAKE_A)
    expect((await reg.modules.sessions.desiredStateOf(sessionId))?.status).toBe('hibernated')
  })

  // POD-8161 acceptance 5a: an api process switches the credential on the row; the run's
  // hand-over meets it before the follower does (here the follower is never told: the write
  // leaves no change). The run reads the row's credential, never the resident copy's.
  it('a credential written on the row before the follower learns it is the one each run starts on, 20 of 20', async () => {
    const store = await openTestStore(':memory:')
    const a = await credential(store, { type: 'openai.api-key', secret: FAKE_A })
    const b = await credential(store, { type: 'openai.api-key', secret: FAKE_B })
    await setDefault(store, 'codex', a)
    const { reg, daemon } = await makeRegistry(store)
    const sessionId = await hibernated(reg, 'codex')
    const machineId = store.hostMachine!.id
    for (let run = 0; run < 20; run++) {
      const [credentialId, secret] = run % 2 === 0 ? [b, FAKE_B] : [a, FAKE_A]
      await seedRows(
        store,
        async () =>
          await store.sessions.updateColumns(fixtureWriteScope(), sessionId, { credentialId }, {}),
      )
      const { result, frames } = await wake(reg, daemon, sessionId)
      expect(result).toMatchObject({ ok: true })
      expect(frames).toHaveLength(1)
      expect(delivered(frames[0])).toEqual({ OPENAI_API_KEY: secret })
      await reg.gateway.routeDaemonFrame(machineId, {
        type: 'bind',
        sessionId,
        cmd: 'codex',
        cwd: '/proj',
        agentKind: 'codex',
        geometry: { cols: 80, rows: 24 },
      })
      await runEnded(reg, sessionId)
      expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    }
  })

  it('a credential removed after the hand-over refuses the start material, and its key is never sent', async () => {
    const store = await openTestStore(':memory:')
    const a = await credential(store, { type: 'openai.api-key', secret: FAKE_A })
    await setDefault(store, 'codex', a)
    const { reg, daemon } = await makeRegistry(store, { runSessionRuns: false })
    const sessionId = await hibernated(reg, 'codex', daemon)
    daemon.length = 0
    await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })
    const command = await nextRunCommand(daemon, sessionId)
    await store.credentials.remove(a)

    const run = await completeRun(reg, store.hostMachine!.id, daemon, command)
    expect(run.material).toMatchObject({ ok: false, reason: ACCESS_REFUSAL_MESSAGES.revoked })
    await vi.waitFor(async () =>
      expect((await reg.modules.sessions.desiredStateOf(sessionId))?.status).toBe('hibernated'),
    )
    expect(JSON.stringify(daemon)).not.toContain(FAKE_A)
  })
})

// Acceptance 3 (review focus 4): old values mean what they meant.
const LEGACY: {
  value: string
  harness: 'claude-code' | 'codex'
  seed?: { type: string; legacyKey?: string; fingerprint?: string }
  env?: Record<string, string>
  credential: boolean
}[] = [
  { value: '', harness: 'claude-code', credential: false },
  { value: 'native:claude-code', harness: 'claude-code', credential: false },
  {
    value: 'native:codex:fp-codex',
    harness: 'codex',
    seed: { type: 'openai.chatgpt-login', fingerprint: 'fp-codex' },
    credential: true,
  },
  {
    value: 'managed:anthropic',
    harness: 'claude-code',
    seed: { type: 'anthropic.api-key', legacyKey: 'managed:anthropic' },
    env: { ANTHROPIC_API_KEY: FAKE_A },
    credential: true,
  },
  {
    value: 'managed:claude-oauth',
    harness: 'claude-code',
    seed: { type: 'anthropic.claude-token', legacyKey: 'managed:claude-oauth' },
    env: { CLAUDE_CODE_OAUTH_TOKEN: FAKE_A },
    credential: true,
  },
  {
    value: 'managed:anthropic:earlier-workspace',
    harness: 'claude-code',
    seed: { type: 'anthropic.api-key', legacyKey: 'managed:anthropic:earlier-workspace' },
    env: { ANTHROPIC_API_KEY: FAKE_A },
    credential: true,
  },
  // The role was shared by every harness: a key codex cannot take meant its own login.
  {
    value: 'managed:anthropic',
    harness: 'codex',
    seed: { type: 'anthropic.api-key', legacyKey: 'managed:anthropic' },
    credential: false,
  },
]

/** Seed after the daemon attached: its attach replaces the host's inventory. */
async function seedLegacy(store: SessionStore, row: (typeof LEGACY)[number]) {
  await reportLogins(store, [{ kind: 'codex', fingerprint: 'fp-codex' }])
  if (!row.seed) return null
  return await credential(store, {
    ...row.seed,
    ...(row.seed.type.endsWith('-login') ? {} : { secret: FAKE_A }),
  })
}

describe('old account ids', () => {
  for (const row of LEGACY) {
    it(`from settings: ${row.harness} with "${row.value}"`, async () => {
      const store = await openTestStore(':memory:')
      const { reg, daemon } = await makeRegistry(store)
      const seeded = await seedLegacy(store, row)
      await setLegacyRole(store, row.value)
      const spawned = await reg.modules.sessions.createSession({
        agentKind: row.harness,
        cwd: '/p',
      })
      await runStarted(reg, spawned.sessionId)
      expect(spawned.credentialId).toBe(row.credential ? seeded : null)
      const frame = spawns(daemon).at(-1)
      expect(delivered(frame)).toEqual(row.env)
    })

    it(`from a stored session: ${row.harness} with "${row.value}"`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'spawn-credential-'))
      dirs.push(dir)
      const file = join(dir, 'podium.db')
      const first = await openTestStore(file)
      const one = await makeRegistry(first)
      await seedLegacy(first, row)
      const sessionId = await hibernated(one.reg, row.harness)
      await one.reg.dispose()
      registries.splice(registries.indexOf(one.reg), 1)
      // The first server is gone with its connection: the old release below writes the file.
      await first.close()

      // The row as a release before credentials wrote it.
      const db = openDatabase(file)
      db.prepare('UPDATE sessions SET account_id = ?, credential_id = NULL WHERE id = ?').run(
        row.value,
        sessionId,
      )
      db.close()

      // The same host: a reopened test store otherwise mints a new machine id.
      const reopened = await openTestStore(file, first.hostMachine!.id)
      const { reg, daemon } = await makeRegistry(reopened)
      await reportLogins(reopened, [{ kind: 'codex', fingerprint: 'fp-codex' }])
      expect((await reopened.sessions.getSession(sessionId))?.status).toBe('hibernated')
      const { result, frames } = await wake(reg, daemon, sessionId)
      expect(result).toMatchObject({ ok: true })
      expect(frames).toHaveLength(1)
      expect(delivered(frames[0])).toEqual(row.env)
    })
  }
})

// POD-6937 (review focus 4): an old `managed:*` id meant the person's own key,
// and with none, a key another member shared with them. It still does after the
// upgrade, for a role setting and for a stored session alike.
describe('an old account id and a key another member shared', () => {
  const BOB = asUserId('user:spawn-credential-shared-bob')

  /**
   * Before the upgrade, Alice (the first admin, custodian of the host) stored a
   * `managed:anthropic` key and shared it with Bob, who has none. With
   * `session`, Bob also has a hibernated session that recorded the old id. The
   * store is reopened, so the start's one-time import moves the key into a
   * credential and its sharing into a grant.
   */
  async function upgraded(session: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'spawn-credential-shared-'))
    dirs.push(dir)
    const file = join(dir, 'podium.db')
    const first = await openTestStore(file)
    const one = await makeRegistry(first)
    const alice = await firstAdminMemberId(first)
    // Alice's own session first: a resume with no owner needs a sole member.
    const sessionId = session ? await hibernated(one.reg, 'claude-code') : undefined
    await memberFacts(first).create(
      { id: BOB, displayName: 'Bob', email: null, role: 'member', createdAt: AT, disabledAt: null },
      'not-a-real-hash',
    )
    // Bob starts his sessions on Alice's host: he uses it (POD-7758).
    await grantMachineUse(first, first.hostMachine!.id, BOB, alice)
    await one.reg.dispose()
    registries.splice(registries.indexOf(one.reg), 1)
    // Alice's key and its share with Bob, as a release before credentials stored them.
    const raw = openDatabase(file)
    raw
      .prepare(
        `INSERT INTO accounts (workspace_id, id, provider, kind, credential, identity, scope, created_at,
           owner_user_id, account_key, ref, shared_with)
         VALUES ('${SELF_HOSTED_WORKSPACE_ID}', ?, 'anthropic', 'api-key', ?, 'masked', 'role', 1, ?, 'managed:anthropic', NULL, ?)`,
      )
      .run(`managed:anthropic@${alice}`, FAKE_A, alice, JSON.stringify([BOB]))
    raw.close()
    if (sessionId) {
      // Bob's row as a release before credentials wrote it.
      const db = openDatabase(file)
      db.prepare(
        'UPDATE sessions SET account_id = ?, credential_id = NULL, owner_user_id = ? WHERE id = ?',
      ).run('managed:anthropic', BOB, sessionId)
      db.close()
    }

    const store = await openTestStore(file, first.hostMachine!.id)
    const { reg, daemon } = await makeRegistry(store)
    const aliceKey = (await store.credentials.findByLegacyKey(alice, 'managed:anthropic'))?.id
    if (!aliceKey) throw new Error('the import moved no key')
    // The import made the old share a grant: Bob may use Alice's key.
    expect(await mayUse(store, BOB, { id: aliceKey, ownerUserId: alice })).toBe('use')
    const current = await store.settings.getSettingsFor(BOB)
    await store.settings.setSettingsFor(
      BOB,
      {
        ...current,
        roles: {
          ...current.roles,
          coding: { ...current.roles.coding, accountId: asAccountId('managed:anthropic') },
        },
      },
      AT,
    )
    return { store, reg, daemon, aliceKey, sessionId }
  }

  const unshare = async (store: SessionStore, aliceKey: CredentialId) =>
    expect(await store.grants.remove(CREDENTIAL_RESOURCE_KIND, aliceKey, BOB, 'use')).toBe(true)

  /** Bob connects a key of his own under the old id, allowed on the host. */
  async function connectBobs(store: SessionStore): Promise<CredentialId> {
    return await seedLegacyKeyCredential(store, {
      owner: BOB,
      accountKey: 'managed:anthropic',
      type: 'anthropic.api-key',
      secret: FAKE_B,
      sentTo: [store.hostMachine!.id],
    })
  }

  const launchAsBob = (reg: SessionRegistry) =>
    started(
      reg,
      reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/p', ownerUserId: BOB }),
    )

  describe('from settings', () => {
    it("runs on Alice's shared key when Bob has none", async () => {
      const { reg, daemon, aliceKey } = await upgraded(false)
      const spawned = await launchAsBob(reg)
      expect(spawned.credentialId).toBe(aliceKey)
      expect(delivered(spawns(daemon).at(-1))).toEqual({ ANTHROPIC_API_KEY: FAKE_A })
    })

    // POD-8457, acceptance 3: the use of a shared credential is on the trail once per start,
    // naming the session and the credential; the session's next turn adds nothing.
    it("records one use of Alice's shared key per start, and none for a later turn", async () => {
      const { store, reg, daemon, aliceKey } = await upgraded(false)
      // A start that can be woken again later: a resume of Bob's conversation.
      const spawned = await reg.modules.issueSessionLifecycle.resumeSession({
        agentKind: 'claude-code',
        cwd: '/p',
        resume: RESUME['claude-code'],
        conversationId: 'c1',
        ownerUserId: BOB,
      })
      await runStarted(reg, spawned.sessionId)
      expect(delivered(spawns(daemon).at(-1))).toEqual({ ANTHROPIC_API_KEY: FAKE_A })
      const uses = async () =>
        (await store.settingsAudit.list(1000)).filter((row) => row.command === 'credentials.use')
      expect(await uses()).toEqual([
        expect.objectContaining({
          outcome: 'applied',
          actorKind: 'user',
          actorId: BOB,
          onBehalfOf: BOB,
          detail: {
            credentialId: aliceKey,
            sessionId: spawned.sessionId,
            machineId: store.hostMachine!.id,
          },
        }),
      ])
      // The next turn of the same session: bound, hibernated and woken on the same key.
      await reg.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'bind',
        sessionId: spawned.sessionId,
        cmd: 'claude',
        cwd: '/p',
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
      })
      await runEnded(reg, spawned.sessionId)
      expect(await reg.modules.sessions.hibernateSession({ sessionId: spawned.sessionId })).toEqual(
        { ok: true },
      )
      const { result, frames } = await wake(reg, daemon, spawned.sessionId)
      expect(result).toMatchObject({ ok: true })
      expect(delivered(frames[0])).toEqual({ ANTHROPIC_API_KEY: FAKE_A })
      expect(await uses()).toHaveLength(1)
      // The trail never holds the key itself.
      expect(JSON.stringify(await store.settingsAudit.list(1000))).not.toContain(FAKE_A)
    })

    it('is refused not-found once Alice unshares, and her key is never sent', async () => {
      const { store, reg, daemon, aliceKey } = await upgraded(false)
      await unshare(store, aliceKey)
      const sent = spawns(daemon).length
      await expect(launchAsBob(reg)).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['not-found'])
      expect(spawns(daemon).length).toBe(sent)
      expect(JSON.stringify(daemon)).not.toContain(FAKE_A)
    })

    it("runs on Bob's own key once he connects one, though Alice's is still shared", async () => {
      const { store, reg, daemon } = await upgraded(false)
      const bobs = await connectBobs(store)
      const spawned = await launchAsBob(reg)
      expect(spawned.credentialId).toBe(bobs)
      expect(delivered(spawns(daemon).at(-1))).toEqual({ ANTHROPIC_API_KEY: FAKE_B })
    })
  })

  describe('from a stored session', () => {
    it("revives on Alice's shared key when Bob has none", async () => {
      const { reg, daemon, sessionId } = await upgraded(true)
      if (!sessionId) throw new Error('no session')
      const { result, frames } = await wake(reg, daemon, sessionId)
      expect(result).toMatchObject({ ok: true })
      expect(frames).toHaveLength(1)
      expect(delivered(frames[0])).toEqual({ ANTHROPIC_API_KEY: FAKE_A })
    })

    it('is refused not-found once Alice unshares, and her key is never sent', async () => {
      const { store, reg, daemon, aliceKey, sessionId } = await upgraded(true)
      if (!sessionId) throw new Error('no session')
      await unshare(store, aliceKey)
      const { result, frames } = await wake(reg, daemon, sessionId)
      expect(result).toEqual({ ok: false, reason: ACCESS_REFUSAL_MESSAGES['not-found'] })
      expect(frames).toEqual([])
      expect(JSON.stringify(daemon)).not.toContain(FAKE_A)
    })

    // POD-7594, review F5: from its revival on, the row names what it runs on,
    // so a removal, an unshare or Bob leaving finds the process by it.
    it('names the key it revived on in its row', async () => {
      const { store, reg, daemon, aliceKey, sessionId } = await upgraded(true)
      if (!sessionId) throw new Error('no session')
      expect(await store.sessions.liveSessionIdsOnCredential(aliceKey)).toEqual([])
      const { result } = await wake(reg, daemon, sessionId)
      expect(result).toMatchObject({ ok: true })
      expect((await store.sessions.getSession(sessionId))?.credentialId).toBe(aliceKey)
      expect(await store.sessions.liveSessionIdsOnCredential(aliceKey)).toEqual([sessionId])
    })

    it("revives on Bob's own key once he connects one, though Alice's is still shared", async () => {
      const { store, reg, daemon, sessionId } = await upgraded(true)
      if (!sessionId) throw new Error('no session')
      await connectBobs(store)
      const { result, frames } = await wake(reg, daemon, sessionId)
      expect(result).toMatchObject({ ok: true })
      expect(frames).toHaveLength(1)
      expect(delivered(frames[0])).toEqual({ ANTHROPIC_API_KEY: FAKE_B })
    })
  })
})

// Epic plan Task 5: the credential crosses only in `access`, only to a daemon
// that offered it, over a connection the server judged safe.
describe('delivery to the daemon (Task 5)', () => {
  it('an older daemon: daemon-too-old, nothing sent, no session, vault never opened (acceptance 1)', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(store, 'claude-code', id)
    const { reg, daemon } = await makeRegistry(store, { caps: [] })
    const open = vi.spyOn(store.vault, 'open')
    const sessionsBefore = (await store.sessions.loadSessions()).length
    const launch = reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/p' })
    await expect(launch).rejects.toBeInstanceOf(CredentialRefusal)
    await expect(launch).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['daemon-too-old'])
    expect(spawns(daemon)).toEqual([])
    expect((await store.sessions.loadSessions()).length).toBe(sessionsBefore)
    expect(open).not.toHaveBeenCalled()
    expect(JSON.stringify(daemon)).not.toContain(FAKE_A)
  })

  it('a plain connection: connection-not-encrypted, nothing sent, vault never opened (acceptance 2)', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(store, 'claude-code', id)
    const { reg, daemon } = await makeRegistry(store, { link: PLAIN_LINK })
    const open = vi.spyOn(store.vault, 'open')
    const launch = reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/p' })
    await expect(launch).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['connection-not-encrypted'])
    expect(spawns(daemon)).toEqual([])
    expect(open).not.toHaveBeenCalled()
  })

  it('a wake over a plain connection: refused with connection-not-encrypted, no secret sent (POD-7680)', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(store, 'claude-code', id)
    const { reg } = await makeRegistry(store)
    const sessionId = await hibernated(reg, 'claude-code')
    // The machine comes back over plain ws.
    const machineId = reg.sessionStore.hostMachine!.id
    reg.gateway.detachDaemon(machineId)
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m), { link: PLAIN_LINK, runSessionRuns: false })
    const result = await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })
    const refusal = ACCESS_REFUSAL_MESSAGES['connection-not-encrypted']
    if (result.ok) {
      // Asked for: the run ends at its hand-over, or its start material is refused.
      await vi.waitFor(async () => {
        const run = await reg.modules.sessions.sessionRun.newestRun(sessionId)
        const material = daemon.find((m) => m.type === 'sessionStartMaterial')
        if (run?.state === 'failed') expect(run.reason).toBe(refusal)
        else {
          const [command] = runCommandsSent(daemon, sessionId)
          if (command && !material) {
            await reg.gateway.routeDaemonFrame(machineId, {
              type: 'sessionStartMaterialRequest',
              requestId: 'plain-1',
              commandId: command.id,
              sessionId,
              cwd: '/proj',
            })
          }
          expect(daemon.find((m) => m.type === 'sessionStartMaterial')).toMatchObject({
            ok: false,
            reason: refusal,
          })
        }
      })
    } else {
      expect(result.reason).toBe(refusal)
    }
    expect(JSON.stringify(daemon)).not.toContain(FAKE_A)
    expect(spawns(daemon)).toEqual([])
  })

  /**
   * POD-7041: a proxy on the server's computer serving plain http to the
   * network forwards a remote daemon's `/daemon` with no X-Forwarded-* header.
   * The server is bound to loopback, so it trusts one proxy hop by default.
   * The link is judged from that upgrade request, as the socket accept does.
   */
  it('a same-computer proxy that forwards no X-Forwarded-* header: connection-not-encrypted, nothing sent', async () => {
    const hops = resolveTrustedProxyHops(undefined, {}, '127.0.0.1')
    expect(hops).toBe(1)
    const viaProxy = (url: string) => daemonLinkFactsOf(new Request(url), '127.0.0.1', hops)

    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(store, 'claude-code', id)
    const { reg, daemon } = await makeRegistry(store, {
      link: viaProxy('http://podium.example/daemon'),
    })
    const open = vi.spyOn(store.vault, 'open')
    const launch = reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/p' })
    await expect(launch).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['connection-not-encrypted'])
    expect(spawns(daemon)).toEqual([])
    expect(open).not.toHaveBeenCalled()
    expect(JSON.stringify(daemon)).not.toContain(FAKE_A)

    // The control: the server's own daemon dialing loopback directly receives it.
    const direct = await openTestStore(':memory:')
    const directId = await credential(direct, { type: 'anthropic.api-key', secret: FAKE_A })
    await setDefault(direct, 'claude-code', directId)
    const local = await makeRegistry(direct, { link: viaProxy('http://127.0.0.1:18787/daemon') })
    await started(
      local.reg,
      local.reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/p' }),
    )
    expect(delivered(spawns(local.daemon)[0])).toEqual({ ANTHROPIC_API_KEY: FAKE_A })
  })

  it('no credential: unchanged on an older daemon and on a plain connection (acceptance 3)', async () => {
    // The older daemon lacks session access; it runs machine commands, as every daemon a start
    // reaches does (POD-7758).
    for (const host of [{ caps: [CAP_MACHINE_COMMANDS_V1] }, { link: PLAIN_LINK }]) {
      const store = await openTestStore(':memory:')
      const { reg, daemon } = await makeRegistry(store, host)
      const spawned = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
      })
      await runStarted(reg, spawned.sessionId)
      expect(spawned.credentialId).toBeNull()
      expect(spawns(daemon)).toHaveLength(1)
      expect(Object.hasOwn(spawns(daemon)[0] ?? {}, 'access')).toBe(false)
    }
  })

  // Acceptance 9: every accepted vault type, on every harness that takes it.
  const VAULT_LINES = HarnessAgent.options.flatMap((harness) =>
    harnessAccepts(harness)
      .filter((line) => CREDENTIAL_TYPES[line.type as CredentialTypeId]?.store === 'vault')
      .map((line) => ({ harness, line })),
  )

  it('enumerates the vault lines it checks (canary)', () => {
    expect(VAULT_LINES.length).toBeGreaterThanOrEqual(3)
    expect(VAULT_LINES.map((v) => `${v.harness}:${v.line.type}`)).toContain(
      'claude-code:anthropic.api-key',
    )
  })

  for (const { harness, line } of VAULT_LINES) {
    it(`${harness} on ${line.type}: the secret is in access, never in env (acceptance 9)`, async () => {
      if (line.deliver.kind !== 'env') throw new Error('a vault line delivers by env')
      const store = await openTestStore(':memory:')
      // A type Podium renews is sealed as its token set; what a session gets
      // is the access token in it (epic Task 15).
      const renewed = CREDENTIAL_TYPES[line.type as CredentialTypeId]?.renewal === 'podium'
      const id = await credential(store, {
        type: line.type,
        secret: renewed ? planTokenSet(FAKE_A) : FAKE_A,
      })
      const { reg, daemon } = await makeRegistry(store)
      await started(
        reg,
        reg.modules.sessions.createSession({
          agentKind: harness,
          cwd: '/p',
          credentialId: id,
          ...(line.drivers?.[0] ? { requestedDriverId: line.drivers[0] } : {}),
        }),
      )
      const frame = spawns(daemon).at(-1)
      expect(frame?.env?.[line.deliver.variable]).toBeUndefined()
      expect(JSON.stringify(frame?.env ?? {})).not.toContain(FAKE_A)
      expect(frame?.access).toEqual({
        credentialId: id,
        delivery: { kind: 'env', variable: line.deliver.variable, secret: FAKE_A },
      })
    })
  }
})

// Epic plan Task 5, acceptance 6 (the server half): a restarted daemon holds no
// secret, so the server sends it again when the daemon reconnects.
describe('after the daemon reconnects (Task 5)', () => {
  async function liveSession(
    reg: SessionRegistry,
    credentialId: CredentialId | null,
  ): Promise<SessionId> {
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
      credentialId,
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/p',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    return sessionId
  }

  /**
   * The daemon comes back holding no record of its sessions, with the processes of `survivors`
   * still alive: the server orders those picked up again from its list (POD-7684).
   */
  async function reconnect(
    reg: SessionRegistry,
    survivors: readonly SessionId[] = [],
  ): Promise<ControlMessage[]> {
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    const after: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => after.push(m))
    await answerHeldAsSurvivors(reg, after, survivors)
    return after
  }

  const indexOf = (frames: ControlMessage[], type: string, sessionId: SessionId) =>
    frames.findIndex(
      (m) => m.type === type && (m as { sessionId?: string }).sessionId === sessionId,
    )

  it('a live session on a vault credential gets its access again, before its reattach', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    const { reg } = await makeRegistry(store)
    const keyed = await liveSession(reg, id)
    const bare = await liveSession(reg, null)
    const after = await reconnect(reg, [keyed, bare])

    const refresh = indexOf(after, 'sessionAccessRefresh', keyed)
    const reattach = indexOf(after, 'reattach', keyed)
    expect(reattach).toBeGreaterThanOrEqual(0)
    expect(refresh).toBeGreaterThanOrEqual(0)
    expect(refresh).toBeLessThan(reattach)
    expect(after[refresh]).toEqual({
      type: 'sessionAccessRefresh',
      sessionId: keyed,
      access: {
        credentialId: id,
        delivery: { kind: 'env', variable: 'ANTHROPIC_API_KEY', secret: FAKE_A },
      },
    })
    // A session on the harness's own login has nothing to refresh.
    expect(indexOf(after, 'reattach', bare)).toBeGreaterThanOrEqual(0)
    expect(indexOf(after, 'sessionAccessRefresh', bare)).toBe(-1)
  })

  it('a credential that can no longer be used sends no refresh, and the refusal is recorded', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    const { reg } = await makeRegistry(store)
    const keyed = await liveSession(reg, id)
    await store.credentials.setStatus(id, 'attention', 'expired')
    const after = await reconnect(reg, [keyed])
    expect(indexOf(after, 'sessionAccessRefresh', keyed)).toBe(-1)
    expect(JSON.stringify(after)).not.toContain(FAKE_A)
    const refused = (await store.settingsAudit.list(100)).filter(
      (row) => row.command === 'credentials.refuse',
    )
    expect(refused.length).toBeGreaterThan(0)
  })

  it('commits exactly one durable audit per refresh before sending it', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    const { reg } = await makeRegistry(store)
    const ids = await Promise.all(Array.from({ length: 3 }, () => liveSession(reg, id)))
    const before = (await store.settingsAudit.list(100)).length
    const append = store.settingsAudit.append.bind(store.settingsAudit)
    const committed: SessionId[] = []
    const sent: SessionId[] = []
    const audit = vi.spyOn(store.settingsAudit, 'append').mockImplementation(async (row) => {
      await append(row)
      if (row.command === 'credentials.deliver') {
        committed.push((row.detail as { sessionId: SessionId }).sessionId)
      }
    })
    try {
      reg.gateway.detachDaemon(store.hostMachine!.id)
      const frames: ControlMessage[] = []
      await attachHostDaemon(reg, (message) => {
        frames.push(message)
        if (message.type !== 'sessionAccessRefresh') return
        sent.push(message.sessionId)
        expect(committed).toEqual(sent)
      })
      await answerHeldAsSurvivors(reg, frames, ids)
    } finally {
      audit.mockRestore()
    }
    expect([...sent].sort()).toEqual([...ids].sort())
    const added = (await store.settingsAudit.list(100)).slice(before)
    expect(added.filter((row) => row.command === 'credentials.deliver')).toHaveLength(ids.length)
  })

  // POD-7574 probed an exited row with a reattach and owed its credential to the bind. Since
  // POD-7684 the server probes nothing: the daemon picks up what survives by itself, and an
  // exited row is never ordered picked up from the list, so nothing of its credential is read.
  it('an exited session is neither picked up nor given its access when the daemon returns', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    const { reg } = await makeRegistry(store)
    const host = store.hostMachine!.id
    const exited: SessionId[] = []
    for (const driverId of ['generic-pty', undefined]) {
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
        credentialId: id,
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(host, {
        type: 'bind',
        sessionId,
        cmd: 'claude',
        cwd: '/p',
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
        ...(driverId ? { driverId } : {}),
      })
      await reg.gateway.routeDaemonFrame(host, { type: 'agentExit', sessionId, code: 0 })
      exited.push(sessionId)
    }
    const before = (await store.settingsAudit.list(100)).length
    const after = await reconnect(reg, exited)
    for (const sessionId of exited) {
      expect(indexOf(after, 'reattach', sessionId)).toBe(-1)
      expect(indexOf(after, 'sessionAccessRefresh', sessionId)).toBe(-1)
      expect((await store.sessions.getSession(sessionId))?.status).toBe('exited')
    }
    expect(JSON.stringify(after)).not.toContain(FAKE_A)
    const added = (await store.settingsAudit.list(100)).slice(before)
    expect(added.filter((row) => row.command.startsWith('credentials.'))).toHaveLength(0)
  })

  // POD-7591: a refusal for a process that still runs stops it; it does not
  // carry on with the secret it already holds.
  describe('a running session whose credential is withdrawn', () => {
    const BOB = asUserId('user:spawn-credential-withdrawn-bob')
    /** The session's stop: one stored park command on its machine (POD-7756). */
    const stopsOf = async (store: SessionStore, sessionId: SessionId) => {
      const row = await store.sessions.getSession(sessionId)
      return row ? await openParkCommands(store, sessionId, asMachineId(row.machineId)) : []
    }
    const refuses = async (store: SessionStore, sessionId: SessionId) =>
      (await store.settingsAudit.list(200)).filter(
        (row) =>
          row.command === 'credentials.refuse' &&
          (row.detail as { sessionId?: string } | null)?.sessionId === sessionId,
      )
    const flags = async (store: SessionStore, sessionId: SessionId, label: string) =>
      (await store.interactions.listOpen(sessionId)).filter((row) =>
        JSON.stringify(row).includes(label),
      )
    const statusOf = async (store: SessionStore, sessionId: SessionId) =>
      (await store.sessions.getSession(sessionId))?.status

    it('a survivor revoked while its daemon was away is stopped as it is picked up again', async () => {
      const store = await openTestStore(':memory:')
      const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
      const { reg } = await makeRegistry(store)
      const keyed = await liveSession(reg, id)
      await store.credentials.setStatus(id, 'revoked')
      const after = await reconnect(reg, [keyed])
      // The reattach still goes out, so the daemon binds what survives; no secret does. The
      // refusal is acted on at once (POD-7684): the stop follows the reattach on the same socket.
      expect(indexOf(after, 'reattach', keyed)).toBeGreaterThanOrEqual(0)
      expect(indexOf(after, 'sessionAccessRefresh', keyed)).toBe(-1)
      // The stop is a saved park command with a stop part (POD-7756, POD-7880): no stop request
      // follows on the socket. It holds the input until the daemon ends the process.
      await vi.waitFor(async () => expect(await stopsOf(store, keyed)).toHaveLength(1))
      expect(after.filter((m) => m.type === 'kill' && m.sessionId === keyed)).toEqual([])
      await vi.waitFor(() => expect(reg.modules.credentialHealth.holdsInput(keyed, id)).toBe(true))
      // Flagged with the reason as the machine takes it, the worktree untouched.
      await vi.waitFor(async () =>
        expect(await flags(store, keyed, 'anthropic.api-key')).toHaveLength(1),
      )
      await vi.waitFor(async () => expect(await endStopsAsDaemon(reg, after, keyed)).toBe(1))
      await vi.waitFor(async () => expect(await statusOf(store, keyed)).not.toBe('live'))
      await vi.waitFor(() => expect(reg.modules.credentialHealth.holdsInput(keyed, id)).toBe(false))
      expect(await refuses(store, keyed)).toHaveLength(1)
      expect(JSON.stringify(after)).not.toContain(FAKE_A)
    })

    /** Alice (first admin, custodian of the host) and Bob, a member, on one registry. */
    async function twoMembers() {
      const store = await openTestStore(':memory:')
      const alice = await firstAdminMemberId(store)
      await memberFacts(store).create(
        {
          id: BOB,
          displayName: 'Bob',
          email: null,
          role: 'member',
          createdAt: AT,
          disabledAt: null,
        },
        'not-a-real-hash',
      )
      const { reg, daemon } = await makeRegistry(store)
      const host = store.hostMachine!.id
      // Bob's sessions run on Alice's host: he uses it (POD-7758).
      await grantMachineUse(store, host, BOB, alice)
      const as = (callerUserId: UserId) =>
        ({
          store,
          callerUserId,
          health: reg.modules.credentialHealth,
          renewal: reg.services.credentialRenewal,
          stops: new DurableStops({ store }),
        }) as const
      const sessionOf = async (ownerUserId: UserId, credentialId: CredentialId) => {
        const { sessionId } = await reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/p',
          credentialId,
          ownerUserId,
        })
        await runStarted(reg, sessionId)
        await reg.gateway.routeDaemonFrame(host, {
          type: 'bind',
          sessionId,
          cmd: 'claude',
          cwd: '/p',
          agentKind: 'claude-code',
          geometry: { cols: 80, rows: 24 },
        })
        return sessionId
      }
      const phase = async (sessionId: SessionId, next: 'working' | 'idle', since: string) =>
        await reportToServer(reg, host, 'sessionAgentState', {
          sessionId,
          state: { phase: next, since, nativeSubagentCount: 0 },
        })
      const bobsSession = (credentialId: CredentialId) => sessionOf(BOB, credentialId)
      const alicesSession = (credentialId: CredentialId) => sessionOf(alice, credentialId)
      return { store, alice, reg, daemon, host, as, bobsSession, alicesSession, phase }
    }

    it('unshare stops a member session on the grant at once, a running turn cut', async () => {
      const { store, alice, reg, daemon, as, bobsSession, alicesSession, phase } =
        await twoMembers()
      const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
      await withPlainCommand('credentials.share', async () => {
        await CREDENTIAL_COMMANDS_TRPC.share.handler(as(alice), {
          credentialId: id,
          grantee: { userId: BOB },
          verb: 'use',
          acknowledgeDisclosure: true,
        })
      })
      const idle = await bobsSession(id)
      const busy = await bobsSession(id)
      await phase(busy, 'working', '2999-01-01T00:00:00.000Z')
      // Alice's own session on her key is not touched.
      const alices = await alicesSession(id)
      await withPlainCommand('credentials.unshare', async () => {
        await CREDENTIAL_COMMANDS_TRPC.unshare.handler(as(alice), {
          credentialId: id,
          grantee: { userId: BOB },
          verb: 'use',
        })
      })
      // Each gets a saved stop now (POD-7880), flagged as the machine takes it; the row parks
      // when the daemon says the process ended.
      for (const sessionId of [idle, busy]) {
        expect(await stopsOf(store, sessionId)).toHaveLength(1)
        // Held by the process holding the machine's link once it reads the saved stop.
        await vi.waitFor(() =>
          expect(reg.modules.credentialHealth.holdsInput(sessionId, id)).toBe(true),
        )
        await vi.waitFor(async () =>
          expect(await flags(store, sessionId, 'anthropic.api-key')).toHaveLength(1),
        )
        expect(await refuses(store, sessionId)).toHaveLength(1)
        await vi.waitFor(async () => expect(await endStopsAsDaemon(reg, daemon, sessionId)).toBe(1))
        await vi.waitFor(async () => expect(await statusOf(store, sessionId)).not.toBe('live'))
        await vi.waitFor(() =>
          expect(reg.modules.credentialHealth.holdsInput(sessionId, id)).toBe(false),
        )
      }
      expect(await stopsOf(store, alices)).toHaveLength(0)
      expect(await statusOf(store, alices)).toBe('live')
    })

    // POD-7594: a member who leaves stops every running session they own, by
    // whatever path their membership ends.
    it("disabling a member lets their running turn finish, then stops their sessions; the owner's runs on", async () => {
      const { store, alice, reg, daemon, as, bobsSession, alicesSession, phase } =
        await twoMembers()
      const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
      await withPlainCommand('credentials.share', async () => {
        await CREDENTIAL_COMMANDS_TRPC.share.handler(as(alice), {
          credentialId: id,
          grantee: { userId: BOB },
          verb: 'use',
          acknowledgeDisclosure: true,
        })
      })
      const idle = await bobsSession(id)
      const busy = await bobsSession(id)
      await phase(busy, 'working', '2999-01-01T00:00:00.000Z')
      const alices = await alicesSession(id)
      await memberFacts(store).disable(BOB, AT, alice)
      await drainMemberAccess(reg)
      // Each of Bob's sessions gets a saved stop for the end of its turn (let-finish); the
      // daemon ends it at once between turns, so the server holds the input meanwhile and flags
      // the session as the machine takes the stop (POD-7880).
      for (const sessionId of [idle, busy]) {
        await vi.waitFor(async () => expect(await stopsOf(store, sessionId)).toHaveLength(1), {
          timeout: 5000,
        })
        await vi.waitFor(async () =>
          expect(await flags(store, sessionId, 'was disabled')).toHaveLength(1),
        )
        await vi.waitFor(() =>
          expect(reg.modules.credentialHealth.holdsInput(sessionId, id)).toBe(true),
        )
      }
      // The row stays running until the machine says the process ended.
      expect(await statusOf(store, busy)).toBe('live')
      await phase(busy, 'idle', '2999-01-01T00:00:01.000Z')
      for (const sessionId of [idle, busy]) {
        expect(await endStopsAsDaemon(reg, daemon, sessionId)).toBe(1)
        await vi.waitFor(async () => expect(await statusOf(store, sessionId)).not.toBe('live'))
        expect(await stopsOf(store, sessionId)).toHaveLength(0)
        // The holds are a cache the local refresh updates after the stop's end commits.
        await vi.waitFor(() =>
          expect(reg.modules.credentialHealth.holdsInput(sessionId, id)).toBe(false),
        )
      }
      expect(await stopsOf(store, alices)).toHaveLength(0)
      expect(await statusOf(store, alices)).toBe('live')
    })

    it('removing a member stops their sessions, removes their own keys everywhere, and no refresh resolves for them', async () => {
      const { store, reg, alice, daemon, host, as, bobsSession } = await twoMembers()
      const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
      await withPlainCommand('credentials.share', async () => {
        await CREDENTIAL_COMMANDS_TRPC.share.handler(as(alice), {
          credentialId: id,
          grantee: 'all-members',
          verb: 'use',
          acknowledgeDisclosure: true,
        })
      })
      const bobsKey = await credential(store, {
        type: 'openai.api-key',
        secret: FAKE_B,
        owner: BOB,
      })
      const bobs = await bobsSession(id)
      // A shell runs on no credential at all; it stops too (security review F1).
      const { sessionId: shell } = await reg.modules.sessions.createSession({
        agentKind: 'shell',
        cwd: '/p',
        ownerUserId: BOB,
      })
      await runStarted(reg, shell)
      await reg.gateway.routeDaemonFrame(host, {
        type: 'bind',
        sessionId: shell,
        cmd: 'bash',
        cwd: '/p',
        agentKind: 'shell',
        geometry: { cols: 80, rows: 24 },
      })
      expect(await statusOf(store, shell)).toBe('live')
      // Not the People page: the membership change itself (security review F2).
      await memberFacts(store).removeMember(BOB, alice)
      await drainMemberAccess(reg)
      for (const sessionId of [bobs, shell]) {
        await vi.waitFor(async () => expect(await stopsOf(store, sessionId)).toHaveLength(1), {
          timeout: 5000,
        })
        await vi.waitFor(async () => expect(await endStopsAsDaemon(reg, daemon, sessionId)).toBe(1))
        await vi.waitFor(async () => expect(await statusOf(store, sessionId)).not.toBe('live'), {
          timeout: 5000,
        })
      }
      expect(await flags(store, bobs, 'was removed')).toHaveLength(1)
      // Bob's own key is removed everywhere, as the system's act.
      await vi.waitFor(async () =>
        expect((await store.credentials.get(bobsKey))?.status).toBe('revoked'),
      )
      expect(await store.credentials.latestSecret(bobsKey)).toBeNull()
      const removal = (await store.settingsAudit.list(200)).find(
        (row) =>
          row.command === 'credentials.remove' &&
          (row.detail as { credentialId?: string } | null)?.credentialId === bobsKey,
      )
      expect(removal).toMatchObject({ actorKind: 'system', onBehalfOf: null })
      // The all-members grant stays for everyone else; Bob gets no refresh from it.
      expect(
        await resolveSessionAccess(store, {
          harness: 'claude-code',
          credentialId: id,
          actingUserId: BOB,
          machineId: host,
        }),
      ).toMatchObject({ ok: false, refusal: 'not-yours' })
      expect(JSON.stringify(daemon.filter((m) => m.type === 'sessionAccessRefresh'))).not.toContain(
        FAKE_A,
      )
    })

    // Security review F4: the stop a disable left waiting will not happen.
    it('enabling a member again lifts the stop their disable left waiting', async () => {
      const { store, alice, reg, daemon, as, bobsSession, phase } = await twoMembers()
      const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
      await withPlainCommand('credentials.share', async () => {
        await CREDENTIAL_COMMANDS_TRPC.share.handler(as(alice), {
          credentialId: id,
          grantee: { userId: BOB },
          verb: 'use',
          acknowledgeDisclosure: true,
        })
      })
      const busy = await bobsSession(id)
      await phase(busy, 'working', '2999-01-01T00:00:00.000Z')
      await memberFacts(store).disable(BOB, AT, alice)
      await drainMemberAccess(reg)
      await vi.waitFor(() => expect(reg.modules.credentialHealth.holdsInput(busy, id)).toBe(true), {
        timeout: 5000,
      })
      await vi.waitFor(async () => expect(await flags(store, busy, 'was disabled')).toHaveLength(1))
      await memberFacts(store).enable(BOB, AT, alice)
      await drainMemberAccess(reg)
      await vi.waitFor(
        () => expect(reg.modules.credentialHealth.holdsInput(busy, id)).toBe(false),
        {
          timeout: 5000,
        },
      )
      await vi.waitFor(async () => expect(await flags(store, busy, 'was disabled')).toHaveLength(0))
      // The handed-over stop is cancelled at the machine, which answers; nothing is left open.
      await vi.waitFor(() =>
        expect(daemon.some((m) => m.type === 'machineCommandCancel')).toBe(true),
      )
      expect(await endStopsAsDaemon(reg, daemon, busy, 'cancelled')).toBe(1)
      await vi.waitFor(async () => expect(await stopsOf(store, busy)).toHaveLength(0))
      await phase(busy, 'idle', '2999-01-01T00:00:01.000Z')
      expect(await statusOf(store, busy)).toBe('live')
    })

    // The final review's note on a manager's disable: a disable is temporary.
    // What the person shared stays usable; only their own sessions stop.
    it("disabling the member who shared a key stops only that member's sessions", async () => {
      const { store, reg, host, as, bobsSession } = await twoMembers()
      const CAROL = asUserId('user:spawn-credential-withdrawn-carol')
      await memberFacts(store).create(
        {
          id: CAROL,
          displayName: 'Carol',
          email: null,
          role: 'member',
          createdAt: AT,
          disabledAt: null,
        },
        'not-a-real-hash',
      )
      // Carol's own key, sent by her to the host, shared with Bob.
      const id = await credential(store, {
        type: 'anthropic.api-key',
        secret: FAKE_A,
        owner: CAROL,
      })
      await store.credentials.allowMachine(id, host, CAROL)
      // Carol's session runs on the host too: she uses it (POD-7758).
      await grantMachineUse(store, host, CAROL)
      await withPlainCommand('credentials.share', async () => {
        await CREDENTIAL_COMMANDS_TRPC.share.handler(as(CAROL), {
          credentialId: id,
          grantee: { userId: BOB },
          verb: 'use',
          acknowledgeDisclosure: true,
        })
      })
      const bobs = await bobsSession(id)
      const { sessionId: carols } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
        credentialId: id,
        ownerUserId: CAROL,
      })
      await runStarted(reg, carols)
      await reg.gateway.routeDaemonFrame(host, {
        type: 'bind',
        sessionId: carols,
        cmd: 'claude',
        cwd: '/p',
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
      })
      await memberFacts(store).disable(CAROL, AT, BOB)
      await drainMemberAccess(reg)
      await vi.waitFor(async () => expect(await stopsOf(store, carols)).toHaveLength(1), {
        timeout: 5000,
      })
      expect(await stopsOf(store, bobs)).toHaveLength(0)
      expect(await statusOf(store, bobs)).toBe('live')
      expect(await refuses(store, bobs)).toHaveLength(0)
    })

    // The sole-admin trace: disabling the only admin, who is also the host's
    // custodian, must stop that person's own session as it stops anyone's. An
    // in-process view read answered nothing while no admin was active, so the
    // session read as not running. The follow-up now reads the session rows in a
    // background worker (POD-7880).
    it("disabling the only admin stops that admin's own session", async () => {
      const { store, alice, reg, daemon, alicesSession } = await twoMembers()
      const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
      const alices = await alicesSession(id)
      await memberFacts(store).disable(alice, AT, BOB)
      await drainMemberAccess(reg)
      await vi.waitFor(async () => expect(await stopsOf(store, alices)).toHaveLength(1), {
        timeout: 5000,
      })
      await vi.waitFor(async () => expect(await endStopsAsDaemon(reg, daemon, alices)).toBe(1))
      await vi.waitFor(async () => expect(await statusOf(store, alices)).not.toBe('live'))
    })

    // Security review F6: a launch whose access was resolved before the removal
    // committed sends no secret.
    it('a launch in flight across the removal sends no secret', async () => {
      const { store, alice, reg, daemon, as } = await twoMembers()
      const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
      await withPlainCommand('credentials.share', async () => {
        await CREDENTIAL_COMMANDS_TRPC.share.handler(as(alice), {
          credentialId: id,
          grantee: 'all-members',
          verb: 'use',
          acknowledgeDisclosure: true,
        })
      })
      // The removal commits while the launch reads the secret, after its access
      // was resolved and before the row is registered.
      const latestSecret = store.credentials.latestSecret.bind(store.credentials)
      let removed = false
      store.credentials.latestSecret = async (credentialId) => {
        if (!removed) {
          removed = true
          await memberFacts(store).removeMember(BOB, alice)
          await drainMemberAccess(reg)
        }
        return await latestSecret(credentialId)
      }
      await expect(
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/p',
          credentialId: id,
          ownerUserId: BOB,
        }),
      ).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['not-yours'])
      expect(removed).toBe(true)
      expect(JSON.stringify(daemon)).not.toContain(FAKE_A)
    })

    // The final review's nit: the owner's own task, still queued when a stop
    // that was not theirs parks the session for good, fails with a notice.
    it("the owner's queued task fails with a notice to them when the stop parks the session for good", async () => {
      const { store, alice, reg, daemon, host, as } = await twoMembers()
      const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
      await withPlainCommand('credentials.share', async () => {
        await CREDENTIAL_COMMANDS_TRPC.share.handler(as(alice), {
          credentialId: id,
          grantee: { userId: BOB },
          verb: 'use',
          acknowledgeDisclosure: true,
        })
      })
      // It reported no resume ref, so a stop parks it as exited, and the task
      // Bob started it with is still waiting for it.
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
        credentialId: id,
        ownerUserId: BOB,
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(host, {
        type: 'bind',
        sessionId,
        cmd: 'claude',
        cwd: '/p',
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
      })
      await seedMessage(store.messages, {
        id: spawnPromptMessageId(sessionId),
        threadId: asThreadId(spawnPromptMessageId(sessionId)),
        inReplyTo: null,
        fromKind: 'operator',
        fromSession: null,
        fromIssue: null,
        toKind: 'session',
        toId: sessionId,
        kind: 'message',
        urgency: 'next-turn',
        lifecycle: 'wait',
        body: 'the task Bob started it with',
        expiresAt: null,
        createdAt: AT,
        deliveryStatus: 'stored',
        deliveredAt: null,
        deliveredTo: null,
        ackedBy: null,
        hop: 0,
        clampedFrom: null,
        remindedAt: null,
      })
      const prompt = spawnPromptMessageId(sessionId)
      await withPlainCommand('credentials.unshare', async () => {
        await CREDENTIAL_COMMANDS_TRPC.unshare.handler(as(alice), {
          credentialId: id,
          grantee: { userId: BOB },
          verb: 'use',
        })
      })
      // The saved stop parks the row when the daemon says the process ended (POD-7880).
      await vi.waitFor(async () => expect(await endStopsAsDaemon(reg, daemon, sessionId)).toBe(1))
      await vi.waitFor(async () =>
        expect((await store.messages.getMessage(prompt))?.deliveryStatus).toBe('failed'),
      )
      // The text stays in the ledger, and the owner is told.
      expect((await store.messages.getMessage(prompt))?.body).toBe('the task Bob started it with')
      const notice = await store.messages.getMessage(failureNoticeId(prompt))
      expect(notice).toMatchObject({ fromKind: 'system', toKind: 'operator' })
      expect(notice?.body).toContain('was not delivered')
    })

    it('a machine withdrawn lets the running turn end, takes no input meanwhile, then stops', async () => {
      const { store, reg, daemon, host, as, bobsSession, phase } = await twoMembers()
      // Bob's own key, sent by him to a machine Alice looks after.
      const id = await credential(store, {
        type: 'anthropic.api-key',
        secret: FAKE_B,
        owner: BOB,
      })
      await store.credentials.allowMachine(id, host, BOB)
      const busy = await bobsSession(id)
      // Resumable: a stop keeps its queue for the revival (one that never
      // reported a resume ref cannot come back, and fails its rows with a notice).
      await reg.gateway.routeDaemonFrame(host, {
        type: 'sessionResumeRef',
        sessionId: busy,
        resume: { kind: 'claude-session', value: 'conv-withdrawn' },
      })
      await phase(busy, 'working', '2999-01-01T00:00:00.000Z')
      await withPlainCommand('credentials.disallowMachine', async () => {
        await CREDENTIAL_COMMANDS_TRPC.disallowMachine.handler(as(BOB), {
          credentialId: id,
          machineId: host,
        })
      })
      // A saved stop for the end of the turn (POD-7880), flagged as the machine takes it.
      expect(await stopsOf(store, busy)).toHaveLength(1)
      await vi.waitFor(() => expect(reg.modules.credentialHealth.holdsInput(busy, id)).toBe(true))
      await vi.waitFor(async () =>
        expect(await flags(store, busy, 'anthropic.api-key')).toHaveLength(1),
      )
      // Input sent now reaches nothing, and stays queued (review F6).
      expect(
        await reg.modules.sessions.queueText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: busy,
          text: 'unsent work',
        }),
      ).toMatchObject({ ok: true, queued: true })
      const handedOn = () => deliverCommandsSent(daemon, busy)
      const queued = async () => (await store.sync.listQueuedMessages(busy)).length
      await vi.waitFor(async () => expect(await queued()).toBe(1))
      expect(handedOn()).toHaveLength(0)
      // The turn ends; the daemon ends the process and says so, and the row parks.
      await phase(busy, 'idle', '2999-01-01T00:00:01.000Z')
      expect(handedOn()).toHaveLength(0)
      await vi.waitFor(async () => expect(await endStopsAsDaemon(reg, daemon, busy)).toBe(1))
      await vi.waitFor(async () => expect(await statusOf(store, busy)).not.toBe('live'))
      await vi.waitFor(() => expect(reg.modules.credentialHealth.holdsInput(busy, id)).toBe(false))
      expect(await stopsOf(store, busy)).toHaveLength(0)
      // Stopped, not delivered and not deleted: it goes out when the session runs again.
      expect(handedOn()).toHaveLength(0)
      expect(await queued()).toBe(1)
    })
  })

  it('refuses a credential revoked while the held list yields', async () => {
    const store = await openTestStore(':memory:')
    const id = await credential(store, { type: 'anthropic.api-key', secret: FAKE_A })
    const { reg } = await makeRegistry(store)
    const ids: SessionId[] = []
    for (let i = 0; i < 3; i++) ids.push(await liveSession(reg, id))
    const before = (await store.settingsAudit.list(100)).length
    const after: ControlMessage[] = []
    let now = 0
    let revoke: Promise<void> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const get = store.credentials.get.bind(store.credentials)
    const reader = vi.spyOn(store.credentials, 'get').mockImplementation(async (credentialId) => {
      // On an async engine the revoke's I/O can outlive the yield timer.
      if (revoke) await revoke
      return await get(credentialId)
    })
    try {
      reg.gateway.detachDaemon(store.hostMachine!.id)
      await attachHostDaemon(reg, (message) => {
        after.push(message)
        if (message.type === 'sessionAccessRefresh' && timer === undefined) {
          now += 12
          timer = setTimeout(() => {
            revoke = store.credentials.setStatus(id, 'revoked')
          }, 0)
        }
      })
      await answerHeldAsSurvivors(reg, after, ids)
      await revoke
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      reader.mockRestore()
      clock.mockRestore()
    }
    expect(revoke).toBeDefined()
    expect(after.filter((message) => message.type === 'sessionAccessRefresh')).toHaveLength(1)
    expect(after.filter((message) => message.type === 'reattach')).toHaveLength(3)
    const added = (await store.settingsAudit.list(100)).slice(before)
    expect(added.filter((row) => row.command === 'credentials.deliver')).toHaveLength(1)
    expect(added.filter((row) => row.command === 'credentials.refuse')).toHaveLength(2)
  })
})
