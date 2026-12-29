/**
 * SWITCHING A SESSION TO ANOTHER CREDENTIAL (credential management §9; epic
 * plan Task 11).
 *
 * `sessions.switchCredential` through the tRPC router, against a fake daemon
 * that runs `session.run` commands (`test-support/session-run.ts`). A switch is
 * saved on the session's row (POD-8118); a running session's switch is ONE
 * restart command (POD-7759): the daemon stops the old process, places the
 * conversation the body names and starts again; the server sends no `kill`, no
 * placement request and no `spawn` for it. Each test reads the command's body
 * (the conversation plan) and the process start the daemon made of it. Planted
 * secrets are obviously fake.
 */

import {
  type AgentKind,
  type AgentRuntimeState,
  asUserId,
  type CredentialId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, CAP_SESSION_ACCESS, homeIdFor } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  type ControlMessage,
  isMachineCommandEnded,
  type MachineCommandState,
  type SessionRunCommandBody,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from './live/relay'
import { ACCESS_REFUSAL_MESSAGES } from './modules/credentials/access'
import { sealCredentialSecret } from './modules/credentials/vault'
import { switchSessionCredential } from './modules/sessions/switch-credential'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import { OPERATOR, permissiveFixturePrincipal } from './test-support/capabilities'
import { reportInventoryToServer } from './test-support/daemon-inventory'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { requestPartsOf } from './test-support/request-parts'
import {
  type ProcessStartFrame,
  runCommandsSent,
  runEnded,
  runStarted,
  scriptRestarts,
} from './test-support/session-run'
import type { WriteContexts } from './write-contexts'

const FAKE_KEY = 'sk-FAKE-switch-key-0001'
const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

type Frame<T extends ControlMessage['type']> = Extract<ControlMessage, { type: T }>

interface DaemonScript {
  /** Spawns after which the harness exits at once (a resume that failed). */
  exitOnSpawn?: (frame: Frame<'spawn'>) => boolean
  /** Spawns that never bind (a daemon that never finishes). */
  noBind?: (frame: Frame<'spawn'>) => boolean
  /** The store's transcript reads, held until the test lets them go. */
  holdTranscripts?: (() => void)[]
}

interface Fixture {
  reg: SessionRegistry
  store: SessionStore
  admin: UserId
  daemon: ControlMessage[]
  script: DaemonScript
  /** The fixture daemon's restarts: its turn check, its placements, its stops (POD-7759). */
  restarts: ReturnType<typeof scriptRestarts>
  caller(): ReturnType<typeof appRouter.createCaller>
  key(
    type: 'anthropic.api-key' | 'openai.api-key' | 'openai.chatgpt-plan',
    label: string,
  ): Promise<CredentialId>
  login(
    type: 'anthropic.claude-login' | 'openai.chatgpt-login',
    label: string,
    fingerprint: string,
  ): Promise<CredentialId>
  /** A running session on `credentialId`, idle, with a resume ref. */
  running(
    agentKind: AgentKind,
    credentialId: CredentialId | null,
    opts?: { driver?: string; resume?: string },
  ): Promise<SessionId>
  state(sessionId: SessionId, phase: AgentRuntimeState['phase']): Promise<void>
  frames<T extends ControlMessage['type']>(type: T): Frame<T>[]
  row(
    sessionId: SessionId,
  ): Promise<
    | { credentialId?: string | null; status?: string; pendingConversationMoveJson?: string }
    | undefined
  >
}

const RESUME_KIND: Record<string, string> = {
  'claude-code': 'claude-session',
  codex: 'codex-thread',
}

let clock = 0
const runtime = (phase: AgentRuntimeState['phase']): AgentRuntimeState => ({
  phase,
  since: new Date(Date.UTC(2026, 10, 17, 0, 0, ++clock)).toISOString(),
  workingMsTotal: 0,
  nativeSubagentCount: 0,
})

/** A subscription the workspace already holds, signed in in its own home on the machine. */
interface KnownLogin {
  id: CredentialId
  label: string
  type: 'anthropic.claude-login' | 'openai.chatgpt-login'
  fingerprint: string
}

async function fixture(
  logins: {
    claude?: string
    codex?: string
    homes?: Record<string, string>
    /** Stored before the machine reports its homes, as when a person added them earlier. */
    known?: readonly KnownLogin[]
  } = {},
): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const admin = await firstAdminMemberId(store)
  for (const known of logins.known ?? []) {
    await store.credentials.insert({
      id: known.id,
      ownerUserId: admin,
      label: known.label,
      type: known.type,
      identity: { fingerprint: known.fingerprint },
    })
  }
  const machineId = store.hostMachine!.id
  const daemon: ControlMessage[] = []
  const script: DaemonScript = {}
  const route = (frame: Parameters<typeof reg.gateway.routeDaemonFrame>[1]) =>
    void reg.gateway.routeDaemonFrame(machineId, frame)
  // The transcript a hand-off reads is the store's newest items (POD-9056): held while the
  // script holds transcripts.
  const chatItems = reg.sessionStore.chatItems
  const newest = chatItems.newest.bind(chatItems)
  chatItems.newest = async (...args) => {
    const held = script.holdTranscripts
    if (held) await new Promise<void>((resolve) => held.push(resolve))
    return await newest(...args)
  }
  await attachHostDaemon(
    reg,
    (message) => {
      daemon.push(message)
      if (message.type === 'machineQuery' && message.kind === 'git.read') {
        void reg.gateway.routeDaemonFrame(machineId, {
          type: 'machineQueryAnswer',
          id: message.id,
          ok: true,
          answer: {
            ok: true,
            output: (message.request as { op: string }).op === 'revParseVerify' ? 'deadbeef' : '',
          },
        })
      }
      // The park ends at once, as a daemon's does for a session it runs (POD-7756).
      if (message.type === 'machineCommand' && message.kind === 'session.park') {
        const command = message
        queueMicrotask(() => {
          void reportToServer(reg, machineId, 'machineCommandResult', {
            epoch: command.epoch,
            id: command.id,
            state: 'succeeded',
            result: { wasRunning: true },
          })
        })
      }
      if (message.type === 'spawn') {
        const frame = message
        queueMicrotask(() => {
          if (script.exitOnSpawn?.(frame)) {
            route({ type: 'agentExit', sessionId: frame.sessionId, code: 1 })
            return
          }
          if (script.noBind?.(frame)) return
          route({
            type: 'bind',
            sessionId: frame.sessionId,
            cmd: frame.agentKind,
            cwd: frame.cwd,
            agentKind: frame.agentKind,
            geometry: { cols: 80, rows: 24 },
          })
        })
      }
    },
    {
      repos: ['/r'],
      caps: [CAP_SESSION_ACCESS, CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_QUERIES_V1],
    },
  )
  // The daemon has run no command yet: everything stored is handed over.
  route({ type: 'machineCommandsReceived', databaseId: 'switch-fixture', epoch: 0, mark: 0 })
  const homeLogins = (harness: 'claude-code' | 'codex') =>
    Object.entries(logins.homes ?? {})
      .filter(([homeId]) => homeId.endsWith(`:${harness}`))
      .map(([homeId, fingerprint]) => ({ homeId, state: 'in' as const, identity: { fingerprint } }))
  await reportInventoryToServer(reg, machineId, {
    os: 'linux',
    arch: 'x64',
    tools: [],
    agents: [
      {
        kind: 'claude-code',
        installed: true,
        login: {
          state: 'in',
          ...(logins.claude ? { identity: { fingerprint: logins.claude } } : {}),
        },
        logins: homeLogins('claude-code'),
      },
      {
        kind: 'codex',
        installed: true,
        login: {
          state: 'in',
          ...(logins.codex ? { identity: { fingerprint: logins.codex } } : {}),
        },
        logins: homeLogins('codex'),
      },
    ],
    runtimeDrivers: [
      { harness: 'claude-code', id: 'claude-pty', family: 'terminal' },
      { harness: 'codex', id: 'codex-pty', family: 'terminal' },
      { harness: 'codex', id: 'codex-app-server', family: 'server' },
    ],
  } as never)
  // The credential turn boundary runs off the state-change bus as a task of its own
  // (relay.ts, `session.stateChanged`). Counted here so a test acts only after it ended: one
  // still running takes a restart asked for meanwhile, and the ask answers nothing.
  const health = reg.live.credentialHealth
  const onTurnBoundary = health.onTurnBoundary.bind(health)
  const boundaries = { started: 0, open: 0 }
  health.onTurnBoundary = async (...args) => {
    boundaries.started += 1
    boundaries.open += 1
    try {
      return await onTurnBoundary(...args)
    } finally {
      boundaries.open -= 1
    }
  }
  const f: Fixture = {
    reg,
    store,
    admin,
    daemon,
    script,
    restarts: scriptRestarts(reg),
    caller: () =>
      appRouter.createCaller({
        ...requestPartsOf(reg),
        repos: {} as never,

        capability: OPERATOR,
        principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
          parentSessionOf: () => undefined,
        }),
      }),
    key: async (type, label) => {
      const record = await store.credentials.insert({ ownerUserId: admin, label, type })
      expect(await sealCredentialSecret(store, record, FAKE_KEY, 0)).toBe(1)
      return record.id
    },
    login: async (type, label, fingerprint) =>
      (
        await store.credentials.insert({
          ownerUserId: admin,
          label,
          type,
          identity: { fingerprint },
        })
      ).id,
    running: async (agentKind, credentialId, opts = {}) => {
      const { sessionId } = await reg.live.sessions.createSession({
        agentKind,
        cwd: '/r',
        ownerUserId: admin,
        credentialId,
        ...(opts.driver ? { requestedDriverId: opts.driver } : {}),
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(machineId, {
        type: 'bind',
        sessionId,
        cmd: agentKind,
        cwd: '/r',
        agentKind,
        geometry: { cols: 80, rows: 24 },
      })
      await reg.gateway.routeDaemonFrame(machineId, {
        type: 'sessionResumeRef',
        sessionId,
        resume: {
          kind: RESUME_KIND[agentKind] as never,
          value: opts.resume ?? `conv-${sessionId.slice(0, 8)}`,
        },
      })
      // The fixture daemon ends the first run when it sees the bind: until then the row is
      // `starting`, which a restart reads as a turn (POD-8068).
      await runEnded(reg, sessionId)
      const started = boundaries.started
      await f.state(sessionId, 'idle')
      await until(
        () => boundaries.started > started && boundaries.open === 0,
        'the first idle state’s credential turn boundary to end',
      )
      return sessionId
    },
    state: async (sessionId, phase) => {
      await reportToServer(reg, machineId, 'sessionAgentState', {
        sessionId,
        state: runtime(phase),
      })
    },
    frames: (type) => daemon.filter((m) => m.type === type) as never,
    row: async (sessionId) => {
      const row = (await store.sessions.loadSessions()).find((r) => r.id === sessionId)
      return row
        ? {
            credentialId: row.credentialId,
            status: row.status,
            ...(row.pendingConversationMoveJson !== undefined
              ? { pendingConversationMoveJson: row.pendingConversationMoveJson }
              : {}),
          }
        : undefined
    },
  }
  return f
}

/** What the daemon was asked, in order: `stop` the old process ended by the server (a
 *  `session.park` command or a `kill`), `run` a `session.run` command, `spawn` a
 *  process start. */
const sequence = (f: Fixture, from: number) =>
  f.daemon.slice(from).flatMap((m) => {
    if (m.type === 'machineCommand' && m.kind === 'session.park') return ['stop']
    if (m.type === 'machineCommand' && m.kind === 'session.run') return ['run']
    if (m.type === 'kill') return ['stop']
    if (m.type === 'spawn') return ['spawn']
    return []
  })

const lastSpawn = (f: Fixture) => (f.frames('spawn') as ProcessStartFrame[]).at(-1)
/** The restart commands of a session handed to the daemon (POD-7759), oldest first. */
const restartsSent = (f: Fixture, sessionId: SessionId) =>
  runCommandsSent(f.daemon, sessionId).filter(
    (command) => (command.body as SessionRunCommandBody).wish.replace === true,
  )
const lastRun = (f: Fixture, sessionId: SessionId) =>
  restartsSent(f, sessionId).at(-1)?.body as SessionRunCommandBody | undefined

const until = async (check: () => boolean | Promise<boolean>, what: string) => {
  const deadline = Date.now() + 10_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** The switch events of `sessionId`, as their audit rows read. */
const switchEvents = async (f: Fixture) =>
  (await f.store.settingsAudit.list(50)).filter((e) => e.command === 'credentials.switch')

/** Wait for a switch's hand-off: the session its `switch` event names. */
const handedOffTo = async (f: Fixture, sessionId: SessionId): Promise<SessionId> => {
  let next: SessionId | undefined
  await until(async () => {
    const text = JSON.stringify(await switchEvents(f))
    next = text.match(/\(handoff: continued in ([^)\s"\\]+)\)/)?.[1] as SessionId | undefined
    return next !== undefined
  }, `the hand-off of ${sessionId}`)
  return next!
}

/** The restart is done once the session has no open run and is live again. */
const restarted = async (f: Fixture, sessionId: SessionId) => {
  await until(
    async () =>
      (await f.store.machineCommands.openOfKindInPartition(
        `session:${sessionId}`,
        'session.run',
      )) === undefined && (await f.row(sessionId))?.status === 'live',
    'the restart to end with the session live',
  )
}

describe('acceptance 1 and 5: an idle session restarts with resume on the new credential', () => {
  it('Claude terminal: a key → a subscription in its own home; one run command places it before the resume', async () => {
    const subB = 'cred_00000000-0000-4000-8000-00000000c1ab' as CredentialId
    const homeB = homeIdFor(subB, 'claude-code')
    // The machine reports Sub B signed in in its own home (§10).
    const f = await fixture({
      homes: { [homeB]: 'fp-claude-b' },
      known: [
        { id: subB, label: 'Sub B', type: 'anthropic.claude-login', fingerprint: 'fp-claude-b' },
      ],
    })
    const keyA = await f.key('anthropic.api-key', 'Key A')
    const sessionId = await f.running('claude-code', keyA, { resume: 'claude-conv-1' })
    const before = f.daemon.length

    const result = await f.caller().sessions.switchCredential({
      sessionId,
      credentialId: subB,
      whenBusy: 'wait',
    })

    expect(result).toEqual({ continuedAs: 'resume' })
    await restarted(f, sessionId)
    // ONE command: the daemon stopped the old process itself, placed the conversation and
    // started again. No kill, no placement and no spawn from the server (POD-7759).
    expect(sequence(f, before)).toEqual(['run', 'spawn'])
    expect(f.restarts.stops).toEqual([sessionId])
    const body = lastRun(f, sessionId)
    expect(body?.wish).toEqual({ origin: 'request', replace: true })
    expect(body?.setup?.priorStatus).toBe('live')
    expect(body?.setup?.conversation).toMatchObject({
      sessionId,
      agentKind: 'claude-code',
      resume: { kind: 'claude-session', value: 'claude-conv-1' },
      toHomeId: homeB,
      account: subB,
      fromAccount: keyA,
    })
    expect(f.restarts.placements).toHaveLength(1)
    const spawn = lastSpawn(f)
    expect(spawn?.resume).toEqual({ kind: 'claude-session', value: 'claude-conv-1' })
    expect(spawn?.access).toEqual({ credentialId: subB, delivery: { kind: 'home', homeId: homeB } })
    expect(await f.row(sessionId)).toMatchObject({ credentialId: subB, status: 'live' })
    // The run placed the saved switch: its end cleared it.
    expect((await f.row(sessionId))?.pendingConversationMoveJson).toBeUndefined()
  })

  it('Codex terminal: subscription A in its home → subscription B in another home', async () => {
    const credA = 'cred_00000000-0000-4000-8000-00000000c0da' as CredentialId
    const credB = 'cred_00000000-0000-4000-8000-00000000c0db' as CredentialId
    const homeA = homeIdFor(credA, 'codex')
    const homeB = homeIdFor(credB, 'codex')
    const f = await fixture({
      homes: { [homeA]: 'fp-codex-a', [homeB]: 'fp-codex-b' },
      known: [
        { id: credA, label: 'Plan A', type: 'openai.chatgpt-login', fingerprint: 'fp-codex-a' },
        { id: credB, label: 'Plan B', type: 'openai.chatgpt-login', fingerprint: 'fp-codex-b' },
      ],
    })
    const sessionId = await f.running('codex', credA, {
      driver: 'codex-pty',
      resume: 'thread-term',
    })
    const before = f.daemon.length

    const result = await f
      .caller()
      .sessions.switchCredential({ sessionId, credentialId: credB, whenBusy: 'wait' })

    expect(result).toEqual({ continuedAs: 'resume' })
    await restarted(f, sessionId)
    expect(sequence(f, before)).toEqual(['run', 'spawn'])
    expect(lastRun(f, sessionId)?.setup?.conversation).toMatchObject({
      resume: { kind: 'codex-thread', value: 'thread-term' },
      toHomeId: homeB,
      account: credB,
      fromAccount: credA,
    })
    const spawn = lastSpawn(f)
    expect(spawn?.resume).toEqual({ kind: 'codex-thread', value: 'thread-term' })
    expect(spawn?.access).toEqual({
      credentialId: credB,
      delivery: { kind: 'home', homeId: homeB },
    })
    expect(spawn?.requestedDriverId).toBe('codex-pty')
  })

  it('Codex server: an API key → subscription in its home, on the app-server driver', async () => {
    const credB = 'cred_00000000-0000-4000-8000-00000000c0eb' as CredentialId
    const homeB = homeIdFor(credB, 'codex')
    const f = await fixture({
      homes: { [homeB]: 'fp-codex-srv' },
      known: [
        { id: credB, label: 'Plan', type: 'openai.chatgpt-login', fingerprint: 'fp-codex-srv' },
      ],
    })
    const key = await f.key('openai.api-key', 'Key')
    const sessionId = await f.running('codex', key, {
      driver: 'codex-app-server',
      resume: 'thread-srv',
    })
    const before = f.daemon.length

    expect(
      await f
        .caller()
        .sessions.switchCredential({ sessionId, credentialId: credB, whenBusy: 'wait' }),
    ).toEqual({ continuedAs: 'resume' })

    await restarted(f, sessionId)
    expect(sequence(f, before)).toEqual(['run', 'spawn'])
    expect(lastRun(f, sessionId)?.setup?.conversation).toMatchObject({
      resume: { kind: 'codex-thread', value: 'thread-srv' },
      toHomeId: homeB,
      account: credB,
      fromAccount: key,
    })
    const spawn = lastSpawn(f)
    expect(spawn?.resume).toEqual({ kind: 'codex-thread', value: 'thread-srv' })
    expect(spawn?.access).toEqual({
      credentialId: credB,
      delivery: { kind: 'home', homeId: homeB },
    })
    expect(spawn?.requestedDriverId).toBe('codex-app-server')
  })

  it('3: the new secret is in neither the command row nor its result; the start material brought it', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)

    await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' })
    await restarted(f, sessionId)

    const id = restartsSent(f, sessionId).at(-1)!.id
    const row = await f.store.machineCommands.get(id)
    expect(row?.bodyJson).not.toContain(FAKE_KEY)
    expect(row?.resultJson ?? '').not.toContain(FAKE_KEY)
    expect(row?.bodyJson).not.toMatch(/"access"|"secret"/)
    // The first start's material, and the restart's: the secret travels only there.
    const material = f
      .frames('sessionStartMaterial')
      .filter((m) => JSON.stringify(m).includes(FAKE_KEY))
    expect(material).toHaveLength(2)
    expect(lastSpawn(f)?.access?.credentialId).toBe(b)
  })
})

describe('acceptance 2: a session in a turn', () => {
  it("whenBusy 'wait' switches at the next turn boundary and the turn is left to finish", async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    await f.state(sessionId, 'working')
    const before = f.daemon.length

    expect(
      await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' }),
    ).toEqual({
      continuedAs: 'resume',
      waitingForTurnEnd: true,
    })
    expect(sequence(f, before)).toEqual([])
    // The wait is the server's (credential health): no run command holds the session's line.
    expect(
      await f.store.machineCommands.openOfKindInPartition(`session:${sessionId}`, 'session.run'),
    ).toBeUndefined()
    expect(f.daemon.slice(before).some((m) => m.type === 'input')).toBe(false)

    await f.state(sessionId, 'idle')
    await until(() => sequence(f, before).includes('spawn'), 'the restarted spawn')
    expect(sequence(f, before)).toEqual(['run', 'spawn'])
    expect(lastSpawn(f)?.access?.credentialId).toBe(b)
  })

  it("whenBusy 'interrupt' stops the turn, then switches at its end", async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    await f.state(sessionId, 'working')
    const before = f.daemon.length

    expect(
      await f
        .caller()
        .sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'interrupt' }),
    ).toEqual({ continuedAs: 'resume', waitingForTurnEnd: true })
    // The stop went to the machine (the terminal's interrupt key, or the `session.interrupt`
    // machine command its daemon runs through the driver, POD-7675).
    await until(
      async () =>
        f.daemon
          .slice(before)
          .some(
            (m) =>
              m.type === 'input' || (m.type === 'machineCommand' && m.kind === 'session.interrupt'),
          ) ||
        (
          await f.reg.sessionStore.machineCommands.waitingAbove(
            f.reg.sessionStore.hostMachine!.id,
            0,
            64,
          )
        ).some((row) => row.kind === 'session.interrupt'),
      'the interrupt',
    )
    expect(sequence(f, before)).toEqual([])
    await f.state(sessionId, 'idle')
    await until(() => sequence(f, before).includes('spawn'), 'the restarted spawn')
    expect(lastSpawn(f)?.access?.credentialId).toBe(b)
  })

  it('6: a stop of the turn while a switch waits is delivered at once: no run stands before it', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    await f.state(sessionId, 'working')
    const before = f.daemon.length
    await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' })

    // A person stops the turn while the switch waits for its end (POD-7675's command).
    await f.caller().sessions.interrupt({ sessionId })
    await until(
      () =>
        f.daemon
          .slice(before)
          .some(
            (m) =>
              m.type === 'input' || (m.type === 'machineCommand' && m.kind === 'session.interrupt'),
          ),
      'the stop of the turn to reach the machine',
    )
    expect(runCommandsSent(f.daemon.slice(before), sessionId)).toEqual([])
    expect(
      await f.store.machineCommands.openOfKindInPartition(`session:${sessionId}`, 'session.run'),
    ).toBeUndefined()
  })

  it('5: a turn the daemon finds running ends the restart in-turn; it runs again at that turn’s end', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    // The turn begins between the server's check and the hand-over: the daemon's state knows.
    let turn = true
    f.restarts.inTurn = async (id) => {
      if (id !== sessionId || !turn) return false
      turn = false
      // A daemon reports the run started before it looks at its own state, and restates that
      // state when the old process goes on (POD-9448). What it reported before that is dropped.
      const { epoch, id: run } = restartsSent(f, sessionId).at(-1)!
      const machine = f.store.hostMachine!.id
      await reportToServer(f.reg, machine, 'machineCommandStarted', { epoch, id: run })
      await f.state(sessionId, 'working')
      return true
    }
    const before = f.daemon.length

    expect(
      await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' }),
    ).toEqual({ continuedAs: 'resume' })
    await until(() => restartsSent(f, sessionId).length > 0, 'the restart to be handed over')
    const first = restartsSent(f, sessionId)[0]!.id
    await until(
      async () => (await f.store.machineCommands.get(first))?.state === 'failed',
      'the in-turn end',
    )
    expect((await f.store.machineCommands.get(first))?.reason).toBe('in-turn')
    // Nothing touched: no stop, no start, and the row is live again.
    expect(f.restarts.stops).toEqual([])
    await until(async () => (await f.row(sessionId))?.status === 'live', 'the row to be live')
    expect(sequence(f, before)).toEqual(['run'])

    await f.state(sessionId, 'idle')
    await until(() => sequence(f, before).includes('spawn'), 'the restart at the turn’s end')
    await restarted(f, sessionId)
    expect(f.restarts.stops).toEqual([sessionId])
    expect(lastRun(f, sessionId)?.setup?.conversation?.fromAccount).toBe(a)
    expect(lastSpawn(f)?.access?.credentialId).toBe(b)
  })
})

describe('acceptance 3: a stopped session changes only its record', () => {
  it('next-wake; the next wake runs on the new credential', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    expect(await f.reg.live.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const before = f.daemon.length

    expect(
      await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' }),
    ).toEqual({
      continuedAs: 'next-wake',
    })
    expect(f.frames('spawn').length).toBe(
      f.daemon.slice(0, before).filter((m) => m.type === 'spawn').length,
    )
    expect((await f.row(sessionId))?.credentialId).toBe(b)
    expect((await f.row(sessionId))?.status).toBe('hibernated')

    const woke = await f.reg.live.sessions.resurrectSession({ sessionId }, {
      onSessionResurrected: () => {},
    } as never)
    expect(woke.ok).toBe(true)
    await runStarted(f.reg, sessionId)
    expect(lastSpawn(f)?.access).toMatchObject({ credentialId: b, delivery: { kind: 'env' } })
  })
})

describe('acceptance 4: refusals change nothing', () => {
  it('not-on-this-machine and wrong-type, and the session still runs on its old credential', async () => {
    const f = await fixture({ claude: 'fp-here' })
    const a = await f.key('anthropic.api-key', 'A')
    const away = await f.login('anthropic.claude-login', 'Elsewhere', 'fp-not-here')
    const openai = await f.key('openai.api-key', 'OpenAI')
    const sessionId = await f.running('claude-code', a)
    const before = f.daemon.length

    await expect(
      f.caller().sessions.switchCredential({ sessionId, credentialId: away, whenBusy: 'wait' }),
    ).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['not-on-this-machine'])
    await expect(
      f.caller().sessions.switchCredential({ sessionId, credentialId: openai, whenBusy: 'wait' }),
    ).rejects.toThrow(ACCESS_REFUSAL_MESSAGES['wrong-type'])

    expect(await f.row(sessionId)).toMatchObject({ credentialId: a, status: 'live' })
    expect(sequence(f, before)).toEqual([])
    const events = await f.store.settingsAudit.list(50)
    expect(events.filter((e) => e.command === 'credentials.switch')).toEqual([])
  })
})

describe('acceptance 7: a resume that cannot happen becomes a handoff', () => {
  it('7: the conversation cannot be placed: the command fails after the stop, the row parks, a new session takes over', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    f.restarts.place = () => ({ ok: false, error: 'not-found' })

    const result = await f
      .caller()
      .sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' })
    // The answer does not wait for the restart: the hand-off is told by its event.
    expect(result).toEqual({ continuedAs: 'resume' })

    const next = await handedOffTo(f, sessionId)
    expect(next).not.toBe(sessionId)
    const run = await f.store.machineCommands.get(restartsSent(f, sessionId).at(-1)!.id)
    expect(run?.state).toBe('failed')
    expect(JSON.parse(run?.resultJson ?? '{}')).toMatchObject({
      oldStopped: true,
      step: 'conversation',
    })
    expect(f.restarts.stops).toEqual([sessionId])
    await runStarted(f.reg, next)
    const spawn = (f.frames('spawn') as ProcessStartFrame[]).find(
      (frame) => frame.sessionId === next,
    )
    expect(spawn?.resume).toBeUndefined()
    expect(spawn?.access?.credentialId).toBe(b)
    expect(JSON.stringify(spawn)).toContain(`continue the work of session ${sessionId}`)
    expect(JSON.stringify(spawn)).toContain('its conversation could not be placed: not-found')
    expect((await f.row(next))?.credentialId).toBe(b)
    // The old session was parked by the failed restart, and stays stopped.
    expect((await f.row(sessionId))?.status).toBe('hibernated')
    expect(JSON.stringify(await switchEvents(f))).toContain(`from ${a} to ${b} (handoff`)
  })

  it('a conversation that is gone takes the switch back: the old process runs on, nothing hands off (POD-9290)', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    f.restarts.gone = () => 'The file of this chat is gone.'
    const started = f.frames('spawn').length

    await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' })
    await until(
      async () => JSON.stringify(await switchEvents(f)).includes('(taken back)'),
      'the switch to be taken back',
    )
    expect(await f.row(sessionId)).toMatchObject({ credentialId: a, status: 'live' })
    expect((await f.row(sessionId))?.pendingConversationMoveJson).toBeUndefined()
    expect(f.restarts.stops).toEqual([])
    expect(f.frames('spawn')).toHaveLength(started)
    const run = await f.store.machineCommands.get(restartsSent(f, sessionId).at(-1)!.id)
    expect(run?.reason).toBe('The file of this chat is gone.')
  })

  it('8: the new process does not come up: hand-off, with the daemon’s reason in the summary', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    f.script.exitOnSpawn = (frame) => frame.sessionId === sessionId && frame.resume !== undefined

    const result = await f
      .caller()
      .sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' })
    expect(result).toEqual({ continuedAs: 'resume' })

    const next = await handedOffTo(f, sessionId)
    await runStarted(f.reg, next)
    const spawn = (f.frames('spawn') as ProcessStartFrame[]).find(
      (frame) => frame.sessionId === next,
    )
    expect(JSON.stringify(spawn)).toContain('the session ended before it bound (agentExit)')
    await until(async () => (await f.row(sessionId))?.status !== 'live', 'the old session to stop')
  })

  it('9: a restart refused at the hand-over touches nothing: the row is live again, nothing is sent, and it hands off', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    // The owner leaves between the switch and the hand-over: the hand-over refuses the start.
    const users = f.store.users as unknown as { get: (userId: string) => Promise<unknown> }
    const get = users.get.bind(users)
    let leave = false
    users.get = async (userId) => (leave && userId === f.admin ? undefined : await get(userId))
    const handOver = f.reg.live.sessions.sessionRun.handOver.bind(f.reg.live.sessions.sessionRun)
    f.reg.live.sessions.sessionRun.handOver = async (command) => {
      leave = true
      try {
        return await handOver(command)
      } finally {
        leave = false
      }
    }
    const before = f.daemon.length
    // The hand-off waits on its transcript read, so the row can be read before it stops it.
    const held: (() => void)[] = []
    f.script.holdTranscripts = held

    await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' })
    await until(async () => {
      const newest = await f.store.machineCommands.newestOfKindInPartition(
        `session:${sessionId}`,
        'session.run',
      )
      return newest?.state === 'failed'
    }, 'the restart to end at its hand-over')
    await until(() => held.length > 0, 'the hand-off to read the transcript')
    expect(runCommandsSent(f.daemon.slice(before), sessionId)).toEqual([])
    expect(f.restarts.stops).toEqual([])
    expect((await f.row(sessionId))?.status).toBe('live')
    // For a switch the hand-off runs, as when the session could not be stopped.
    for (const answer of held) answer()
    const next = await handedOffTo(f, sessionId)
    expect(next).not.toBe(sessionId)
  })

  it('10: the answer is resume as soon as the command exists, with a daemon that never finishes', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)
    f.script.noBind = (frame) => frame.sessionId === sessionId

    expect(
      await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' }),
    ).toEqual({ continuedAs: 'resume' })
    expect(
      await f.store.machineCommands.openOfKindInPartition(`session:${sessionId}`, 'session.run'),
    ).toBeDefined()
  })
})

describe('acceptance 8: switching to no credential', () => {
  it("runs on the harness's own login in its own directory", async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const sessionId = await f.running('claude-code', a, { resume: 'to-none' })

    expect(
      await f
        .caller()
        .sessions.switchCredential({ sessionId, credentialId: null, whenBusy: 'wait' }),
    ).toEqual({
      continuedAs: 'resume',
    })
    await restarted(f, sessionId)
    expect(lastRun(f, sessionId)?.setup?.conversation).toMatchObject({
      toHomeId: 'default',
      account: 'none',
      fromAccount: a,
    })
    expect(lastSpawn(f)?.access).toBeUndefined()
    expect(lastSpawn(f)?.resume?.value).toBe('to-none')
    expect((await f.row(sessionId))?.credentialId ?? null).toBeNull()
  })
})

describe('what a switch leaves alone', () => {
  it('the credential it already runs on: nothing recorded, nothing restarted', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const sessionId = await f.running('claude-code', a)
    const before = f.daemon.length

    expect(
      await f.caller().sessions.switchCredential({ sessionId, credentialId: a, whenBusy: 'wait' }),
    ).toEqual({ continuedAs: 'resume' })
    expect(sequence(f, before)).toEqual([])
    const events = await f.store.settingsAudit.list(50)
    expect(events.filter((e) => e.command === 'credentials.switch')).toEqual([])
  })

  it('2: Codex to a ChatGPT plan: the command carries the account it leaves and the plan’s model provider', async () => {
    const f = await fixture()
    const key = await f.key('openai.api-key', 'Key')
    const plan = await f.key('openai.chatgpt-plan', 'Plan')
    const sessionId = await f.running('codex', key, { driver: 'codex-app-server' })

    await f.caller().sessions.switchCredential({ sessionId, credentialId: plan, whenBusy: 'wait' })
    await until(() => restartsSent(f, sessionId).length > 0, 'the restart')

    const body = lastRun(f, sessionId)
    expect(body?.setup?.conversation).toMatchObject({
      account: plan,
      fromAccount: key,
      modelProvider: 'podium_chatgpt_plan',
    })
  })
})

describe('a restart on renewed access (no switch)', () => {
  it('4: one run command, stopped and started, no conversation moved; a failure is logged, no hand-off', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const sessionId = await f.running('claude-code', a)
    const before = f.daemon.length

    expect(await f.reg.live.credentialHealth.restartAtTurnBoundary(sessionId)).toEqual({
      ok: true,
    })
    await restarted(f, sessionId)
    expect(sequence(f, before)).toEqual(['run', 'spawn'])
    expect(f.restarts.stops).toEqual([sessionId])
    const body = lastRun(f, sessionId)
    expect(body?.wish).toMatchObject({ replace: true })
    expect(body?.setup?.conversation).toBeUndefined()
    expect(f.restarts.placements).toEqual([])
    expect(lastSpawn(f)?.access?.credentialId).toBe(a)

    // The new process does not come up this time: logged, and nothing hands off.
    f.script.exitOnSpawn = (frame) => frame.sessionId === sessionId
    const sessionsBefore = (await f.store.sessions.loadSessions()).length
    await f.reg.live.credentialHealth.restartAtTurnBoundary(sessionId)
    await until(
      async () =>
        (await f.store.machineCommands.openOfKindInPartition(
          `session:${sessionId}`,
          'session.run',
        )) === undefined,
      'the failed restart to end',
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await f.store.sessions.loadSessions()).length).toBe(sessionsBefore)
    expect(await switchEvents(f)).toEqual([])
  })
})

describe('acceptance 9: the switch event', () => {
  it('names who switched, from which credential and to which', async () => {
    const f = await fixture()
    const a = await f.key('anthropic.api-key', 'A')
    const b = await f.key('anthropic.api-key', 'B')
    const sessionId = await f.running('claude-code', a)

    await f.caller().sessions.switchCredential({ sessionId, credentialId: b, whenBusy: 'wait' })

    const events = await switchEvents(f)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ actorId: f.admin })
    expect(JSON.stringify(events[0])).toContain(`from ${a} to ${b}`)
    expect(JSON.stringify(events)).not.toContain(FAKE_KEY)
    void asUserId
  })
})

describe('a switch saved on the session, placed by its next start (POD-8118)', () => {
  const PLAN_PROVIDER = 'podium_chatgpt_plan'

  /** A Codex session on an API key, stopped, with a conversation to resume. */
  const stoppedCodex = async (f: Fixture) => {
    const key = await f.key('openai.api-key', 'Key')
    const keyB = await f.key('openai.api-key', 'Key B')
    const keyC = await f.key('openai.api-key', 'Key C')
    // The fixture daemon cannot run a plan (it has no token for it): only the plan carried is
    // asserted for it.
    const plan = await f.key('openai.chatgpt-plan', 'Plan')
    const sessionId = await f.running('codex', key, {
      driver: 'codex-app-server',
      resume: 'thread-wake',
    })
    expect(await f.reg.live.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    return { key, keyB, keyC, plan, sessionId }
  }
  const wake = async (f: Fixture, sessionId: SessionId) => {
    const woke = await f.reg.live.sessions.resurrectSession({ sessionId }, {
      onSessionResurrected: () => {},
    } as never)
    expect(woke.ok).toBe(true)
  }
  /** The wakes after the session was stopped: not its first start, not a restart. */
  const wakes = (f: Fixture, sessionId: SessionId) =>
    runCommandsSent(f.daemon, sessionId).filter(
      (command) =>
        !command.id.endsWith(':first-start') &&
        (command.body as SessionRunCommandBody).wish.replace !== true,
    )
  const lastWake = (f: Fixture, sessionId: SessionId) =>
    wakes(f, sessionId).at(-1)?.body as SessionRunCommandBody | undefined
  const move = async (f: Fixture, sessionId: SessionId) =>
    (await f.row(sessionId))?.pendingConversationMoveJson
  const moveOf = async (f: Fixture, sessionId: SessionId) =>
    JSON.parse((await move(f, sessionId)) ?? 'null') as unknown
  const switchTo = async (f: Fixture, sessionId: SessionId, credentialId: CredentialId) =>
    await f.caller().sessions.switchCredential({ sessionId, credentialId, whenBusy: 'wait' })
  const ended = async (f: Fixture, id: string) => {
    await until(async () => {
      const state = (await f.store.machineCommands.get(id))?.state
      return state !== undefined && isMachineCommandEnded(state as MachineCommandState)
    }, 'the run to end')
    return (await f.store.machineCommands.get(id))!
  }

  it('1: a stopped session switched to another provider wakes with its conversation placed from the old account, with the new provider; nothing asked at the switch', async () => {
    const f = await fixture()
    const { key, plan, sessionId } = await stoppedCodex(f)
    const before = f.daemon.length

    expect(await switchTo(f, sessionId, plan)).toEqual({ continuedAs: 'next-wake' })
    // Nothing was asked of the machine: the switch is on the row.
    expect(f.daemon.slice(before)).toEqual([])
    expect(await moveOf(f, sessionId)).toEqual({
      fromAccount: key,
      toAccount: plan,
      modelProvider: PLAN_PROVIDER,
    })

    await wake(f, sessionId)
    await until(() => wakes(f, sessionId).length > 0, 'the wake handed over')
    expect(lastWake(f, sessionId)?.setup?.conversation).toMatchObject({
      resume: { kind: 'codex-thread', value: 'thread-wake' },
      account: plan,
      fromAccount: key,
      modelProvider: PLAN_PROVIDER,
    })
  })

  it('1: the wake that placed it runs on the new login, and its end empties the column', async () => {
    const f = await fixture()
    const { key, keyB, sessionId } = await stoppedCodex(f)
    await switchTo(f, sessionId, keyB)
    expect(await moveOf(f, sessionId)).toEqual({ fromAccount: key, toAccount: keyB })

    await wake(f, sessionId)
    await runStarted(f.reg, sessionId)
    const [handed] = wakes(f, sessionId)
    expect((handed!.body as SessionRunCommandBody).setup?.conversation).toMatchObject({
      account: keyB,
      fromAccount: key,
    })
    expect((await ended(f, handed!.id)).state).toBe('succeeded')
    expect(lastSpawn(f)?.access?.credentialId).toBe(keyB)
    expect(await move(f, sessionId)).toBeUndefined()
  })

  it('3: two switches before one start: taken from the first login’s account, placed for the last', async () => {
    const f = await fixture()
    const { key, keyB, plan, sessionId } = await stoppedCodex(f)
    await switchTo(f, sessionId, keyB)
    await switchTo(f, sessionId, plan)

    await wake(f, sessionId)
    await until(() => wakes(f, sessionId).length > 0, 'the wake handed over')
    expect(lastWake(f, sessionId)?.setup?.conversation).toMatchObject({
      account: plan,
      fromAccount: key,
      modelProvider: PLAN_PROVIDER,
    })
  })

  it('4: a switch during the start is not lost: it moves on to the account the start placed the conversation for', async () => {
    const f = await fixture()
    const { key, keyB, keyC, sessionId } = await stoppedCodex(f)
    const machineId = f.store.hostMachine!.id
    await switchTo(f, sessionId, keyB)
    // The start is held before its process binds: a switch arrives meanwhile.
    f.script.noBind = (frame) => frame.sessionId === sessionId
    await wake(f, sessionId)
    await runStarted(f.reg, sessionId)
    await switchTo(f, sessionId, keyC)
    expect(await moveOf(f, sessionId)).toEqual({ fromAccount: key, toAccount: keyC })
    f.script.noBind = undefined
    await f.reg.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd: '/r',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    })
    const [held] = wakes(f, sessionId)
    expect((held!.body as SessionRunCommandBody).setup?.conversation).toMatchObject({
      account: keyB,
      fromAccount: key,
    })
    expect((await ended(f, held!.id)).state).toBe('succeeded')
    // The held start placed the conversation under Key B: the later switch goes on from there,
    // saved for the next start, or carried by a later run already.
    const carriedOn = () =>
      runCommandsSent(f.daemon, sessionId).some((command) => {
        const conversation = (command.body as SessionRunCommandBody).setup?.conversation
        return conversation?.account === keyC && conversation.fromAccount === keyB
      })
    if (!carriedOn()) {
      expect(await moveOf(f, sessionId)).toEqual({ fromAccount: keyB, toAccount: keyC })
    }
  })

  it('4: a failed run keeps the switch; a switch back to the first login clears it', async () => {
    const f = await fixture()
    const { key, keyB, sessionId } = await stoppedCodex(f)
    await switchTo(f, sessionId, keyB)
    f.script.exitOnSpawn = (frame) => frame.sessionId === sessionId
    await wake(f, sessionId)
    await until(() => wakes(f, sessionId).length > 0, 'the wake handed over')
    const [failed] = wakes(f, sessionId)
    expect((failed!.body as SessionRunCommandBody).setup?.conversation).toMatchObject({
      fromAccount: key,
    })
    expect((await ended(f, failed!.id)).state).toBe('failed')
    expect(await moveOf(f, sessionId)).toEqual({ fromAccount: key, toAccount: keyB })

    // Back to the first login: nothing to move.
    await switchTo(f, sessionId, key)
    expect(await move(f, sessionId)).toBeUndefined()
    expect((await f.row(sessionId))?.credentialId).toBe(key)
  })

  it('4a, 5: a switch in a turn, served without the session object, is carried with its provider by the restart at the turn end', async () => {
    const f = await fixture()
    const key = await f.key('openai.api-key', 'Key')
    const plan = await f.key('openai.chatgpt-plan', 'Plan')
    const sessionId = await f.running('codex', key, { driver: 'codex-app-server' })
    await f.state(sessionId, 'working')
    const before = f.daemon.length

    // The request as an api process serves it: rows and a writer; no session object is read
    // and the switcher keeps nothing.
    const writes = (f.reg as unknown as { writes: WriteContexts }).writes
    expect(
      await switchSessionCredential(
        { store: f.store, writer: writes.system('sessions.lifecycle') },
        { sessionId, credentialId: plan, whenBusy: 'wait' },
        f.admin,
      ),
    ).toEqual({ continuedAs: 'resume', waitingForTurnEnd: true })
    expect(f.daemon.slice(before)).toEqual([])

    // The machine process hears the turn's end and reads the switch from the row.
    await f.state(sessionId, 'idle')
    await until(() => restartsSent(f, sessionId).length > 0, 'the restart at the turn’s end')
    expect(lastRun(f, sessionId)?.setup?.conversation).toMatchObject({
      account: plan,
      fromAccount: key,
      modelProvider: PLAN_PROVIDER,
    })
    // The fixture cannot run a plan: that restart fails, and the switch stays for the next start.
    expect((await ended(f, restartsSent(f, sessionId)[0]!.id)).state).toBe('failed')
    expect(await moveOf(f, sessionId)).toEqual({
      fromAccount: key,
      toAccount: plan,
      modelProvider: PLAN_PROVIDER,
    })
  })
})
