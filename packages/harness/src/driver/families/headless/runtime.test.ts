/**
 * THE HEADLESS RUNTIME DRIVER, PINNED (POD-4392; moved with the driver from
 * apps/daemon/src/runtime/headless-driver.test.ts in POD-4614).
 *
 * Every guard in `runtime.ts` has a negative test that goes red when the guard
 * is neutered: digest mismatch, missing identity, no-tools verdict,
 * native-account fence, same-turn collision, busy, structured-permissions and
 * attachment refusals, unsupported deliveries, adopt identity and ack identity.
 * The turn-execution seam is injected — these prove the DRIVER's semantics;
 * the hosted turn itself is covered by `turn.test.ts` (and, under a real
 * podium-host across a daemon restart, by the daemon's
 * `headless-turn-restart.integration.test.ts`).
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asAccountId, asSessionId, type SessionId } from '@podium/model'
import { DEFAULT_SESSION_POSTURE, type SessionPosture } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { supported } from '../../../manifest.js'
import { harnessAdapterFor, registerTestManifest } from '../../../registry.js'
import {
  type AgentSessionHandle,
  canonicalHeadlessContractFacts,
  type RuntimeEvent,
  resolveProcedures,
  type SessionSpec,
  type TurnInput,
} from '../../contract.js'
import { createMemoryAttachmentStager } from '../../testing/attachment-stager.js'
import { installContextFixture } from '../../testing/context-fixture.js'
import { createMemoryDriverSlots } from '../../testing/driver-slots.js'
import {
  testHarnessContext,
  testSessionTerms,
  testTurnPosturePort,
} from '../../testing/harness-context.js'
import type { AttachmentRef } from '../../turns.js'
import type { EngineAttachment, EngineProcessOwner } from '../engine-supervision.js'
import { composeHeadlessInvocation } from './invocation.js'
import {
  assertNativeHeadlessAccount,
  createHeadlessRuntime,
  type HeadlessDriverHost,
  type HeadlessDriverRunners,
  type HeadlessRuntime,
  headlessCapabilities,
} from './runtime.js'
import { testHarnessSnapshot } from './test-support.js'
import type { HostedTurnDeps } from './turn.js'
import type {
  HeadlessEmit,
  HeadlessTurnHooks,
  HeadlessTurnOutcome,
  HeadlessTurnSpec,
  HostedTurnIdentity,
} from './types.js'
import { encodeTurnMarker, turnIdentityHash } from './wrapper.js'

/** The session entries the driver binds its handles onto (POD-4512/4610):
 *  the harness's stand-in slots, same compare-and-release rule as the daemon's. */
const testSessions = createMemoryDriverSlots

/** The session layer's process owner, as the driver hands it on: never called
 *  by the fake runners, only passed through. */
const OWNER: EngineProcessOwner = {
  startEngine: () => Promise.reject(new Error('fake owner: no processes here')),
  reattachEngine: () => Promise.reject(new Error('fake owner: no processes here')),
  engineAlive: async () => false,
  destroyEngine: async () => {},
}

const ACCOUNT = 'native:claude-code:fp-1'
const OTHER_ACCOUNT = 'native:claude-code:fp-2'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeTurn {
  hooks?: HeadlessTurnHooks
  identity: HostedTurnIdentity
  deps: HostedTurnDeps
  spec: HeadlessTurnSpec
  emit: HeadlessEmit
  onPermission?: (request: {
    id: string
    toolName: string
    input?: unknown
    suggestions?: readonly unknown[]
  }) => void
  answered: { interactionId: string; answer: { decision: string; feedback?: string } }[]
  interrupted: boolean
  interruptCalls: number
  resolve: (outcome: HeadlessTurnOutcome) => void
  reject: (error: unknown) => void
}

function makeRunners(): HeadlessDriverRunners & {
  turns: FakeTurn[]
} {
  const turns: FakeTurn[] = []
  const start = (
    identity: HostedTurnIdentity,
    deps: HostedTurnDeps,
    spec: HeadlessTurnSpec,
    emit: HeadlessEmit,
    hooks?: HeadlessTurnHooks,
  ) => {
    let resolve!: (outcome: HeadlessTurnOutcome) => void
    let reject!: (error: unknown) => void
    const done = new Promise<HeadlessTurnOutcome>((res, rej) => {
      resolve = res
      reject = rej
    })
    const turn: FakeTurn = {
      hooks,
      identity,
      deps,
      spec,
      emit,
      ...(hooks?.onPermission ? { onPermission: hooks.onPermission } : {}),
      answered: [],
      interrupted: false,
      interruptCalls: 0,
      resolve,
      reject,
    }
    turns.push(turn)
    return {
      done,
      interrupt: () => {
        turn.interrupted = true
        turn.interruptCalls += 1
      },
      answerPermission: (
        interactionId: string,
        answer: { decision: string; feedback?: string },
      ) => {
        turn.answered.push({ interactionId, answer })
      },
    }
  }
  const runners: HeadlessDriverRunners & {
    turns: FakeTurn[]
  } = {
    turns,
    runTurn: (deps, input) => start(input.identity, deps, input.spec, input.emit, input.hooks),
  }
  return runners
}

describe('invocation observation ownership', () => {
  it('pins a fresh reused-session writer to the dispatch version, never its creation version', async () => {
    const { runtime, host, runners } = makeRuntime()
    const sessionId = asSessionId('reused-writer-version')
    const created = testHarnessContext({
      kind: 'codex',
      executable: '/selected/codex',
      version: 'codex-cli 0.169.0',
      generation: 1,
    })
    let version = 'codex-cli 0.169.0'
    host.snapshot = async () => ({
      ...testHarnessSnapshot({}, 2),
      executables: new Map([
        ['codex', { kind: 'codex', path: '/selected/codex', version, generation: 2 }],
      ]),
    })
    const binds = vi.spyOn(host, 'bindHeadlessSession')
    const handle = await runtime.createWithId(
      sessionId,
      makeSpec('codex', { harnessContext: created }),
    )
    try {
      await handle.send(makeTurn(sessionId, { sessionUuid: 'codex-native' }), {
        delivery: 'when-ready',
        origin: 'human',
      })
      const first = runners.turns[0]!
      first.hooks?.onInvocationStart?.({
        harnessContext: first.spec.harnessContext,
        startedAtMs: 1000,
        nativeSessionId: 'codex-native',
      })
      first.resolve({ harnessSessionId: 'codex-native', output: 'first' })
      await Promise.resolve()
      version = 'codex-cli 0.170.0'
      await handle.send(makeTurn(sessionId, { turnId: 'second-writer' }), {
        delivery: 'when-ready',
        origin: 'human',
      })
      const second = runners.turns[1]!
      expect(second.spec.harnessContext?.installation).toEqual({
        kind: 'codex',
        executable: '/selected/codex',
        version: 'codex-cli 0.170.0',
        generation: 2,
        provenance: 'external',
      })
      expect(created.installation.version).toBe('codex-cli 0.169.0')
      second.hooks?.onInvocationStart?.({
        harnessContext: second.spec.harnessContext,
        startedAtMs: 2000,
        nativeSessionId: 'codex-native',
      })
      expect(binds.mock.calls.at(-1)?.[4]).toMatchObject({
        harnessContext: second.spec.harnessContext,
        startedAtMs: 2000,
      })
    } finally {
      runtime.dispose()
    }
  })
  it.each([
    { drivers: undefined, scope: 'session', installs: false },
    { drivers: ['other-driver'], scope: 'session', installs: false },
    { drivers: ['headless'], scope: 'home', installs: false },
    { drivers: ['headless'], scope: 'session', installs: true },
  ] as const)('installs only explicit session declarations for an unknown harness: %j', async ({
    drivers,
    scope,
    installs,
  }) => {
    const fixture = installContextFixture()
    const adapter = harnessAdapterFor('fixture')!
    const install = vi.fn(async () => ({ args: [] }))
    const release = registerTestManifest({
      ...adapter,
      instrumentation: supported({
        driverIds: drivers,
        scope:
          scope === 'session' ? { kind: 'session' } : { kind: 'home', homeOf: () => '/unused' },
        install,
        hookTransport: 'loopback-http',
        payloadCodec: {
          eventName: () => undefined,
          sessionId: () => undefined,
          transcriptPath: () => undefined,
          decode: async () => [],
        },
      }),
    })
    const { runtime, host, runners } = makeRuntime()
    const root = mkdtempSync(join(tmpdir(), 'headless-observation-'))
    roots.push(root)
    const listen = vi.fn(() => () => {})
    host.instrumentation = {
      settingsDir: root,
      endpointFor: () => 'http://127.0.0.1:1/hooks/test',
      listen,
    }
    const sessionId = asSessionId('synthetic-observation')
    const context = testHarnessContext({ kind: adapter.kind, version: 'pinned-v1' })
    try {
      const handle = await runtime.createWithId(
        sessionId,
        makeSpec('fixture', { harnessContext: context }),
      )
      expect(
        (await handle.send(makeTurn(sessionId), { delivery: 'when-ready', origin: 'human' }))
          .outcome,
      ).toBe('accepted')
      const turn = runners.turns[0]!
      expect(Boolean(turn.deps.instrumentation)).toBe(installs)
      if (installs) {
        await turn.deps.instrumentation!.install('invented-callback')
        expect(install).toHaveBeenCalledWith(
          expect.objectContaining({
            extensionsAllowed: true,
            harnessContext: turn.spec.harnessContext,
          }),
        )
        expect(turn.spec.harnessContext?.roots).toBe(context.roots)
        expect(turn.spec.harnessContext?.installation.version).toBe('')
      }
      expect(listen).not.toHaveBeenCalled()
    } finally {
      runtime.dispose()
      release()
      fixture.release()
    }
  })

  it('fences replaced turns, old generations, foreign native ids and disposed handlers before decoding', async () => {
    const fixture = installContextFixture()
    const { runtime, runners } = makeRuntime()
    const sessionId = asSessionId('synthetic-callback-lifetime')
    try {
      const spec = makeSpec('fixture', {
        harnessContext: testHarnessContext({ kind: harnessAdapterFor('fixture')!.kind }),
      })
      const handle = await runtime.resumeWithId(
        sessionId,
        { kind: 'fixture-session', value: 'primary' },
        { ...spec, observerGeneration: 7 },
      )
      expect(await handle.snapshot()).toMatchObject({
        observerGeneration: 7,
        cursor: { providerSessionId: 'primary' },
      })
      await handle.send(makeTurn(sessionId), { delivery: 'when-ready', origin: 'human' })
      const first = runners.turns[0]!
      first.hooks!.onNativePayload!({ id: 'first', percent: 10, nativeSessionId: 'primary' })
      expect((await handle.snapshot()).context?.context.status).toBe('available')
      await handle.send(makeTurn(sessionId, { turnId: 'replacement' }), {
        delivery: 'interrupt',
        origin: 'human',
      })
      const second = runners.turns[1]!
      const before = (await handle.snapshot()).context
      first.hooks!.onNativePayload!({ id: 'late-first', percent: 99, nativeSessionId: 'primary' })
      second.hooks!.onNativePayload!({
        id: 'foreign-session',
        percent: 99,
        nativeSessionId: 'foreign',
      })
      expect((await handle.snapshot()).context).toEqual(before)
      second.hooks!.onNativePayload!({ id: 'second', percent: 20, nativeSessionId: 'primary' })
      expect((await handle.snapshot()).context?.context).toMatchObject({
        status: 'available',
        sample: { id: 'second' },
      })
      await runtime.resumeWithId(sessionId, { kind: 'fixture-session', value: 'next-native' }, spec)
      second.hooks!.onNativePayload!({
        id: 'late-generation',
        percent: 99,
        nativeSessionId: 'next-native',
      })
      expect((await handle.snapshot()).context?.context.status).toBe('pending')
      runtime.dispose()
      second.hooks!.onNativePayload!({ id: 'disposed', percent: 99 })
      expect(fixture.bindings.at(-1)?.signal.aborted).toBe(true)
    } finally {
      runtime.dispose()
      fixture.release()
    }
  })
})

interface FakeHost extends HeadlessDriverHost {
  binds: { sessionId: SessionId; agentKind: string; cwd: string; resumeValue: string }[]
  sent: DaemonMessage[]
  envs: Record<string, string>[]
  nativeAccount: 'ok' | 'mismatch'
  historyItems: { id: string; role: 'user' | 'assistant'; text: string }[]
}

function makeRuntime(overrides: Partial<Pick<FakeHost, 'nativeAccount'>> = {}): {
  runtime: HeadlessRuntime
  host: FakeHost
  runners: ReturnType<typeof makeRunners>
  /** The session entries the driver binds its handles onto (POD-4512). */
  sessions: ReturnType<typeof testSessions>
} {
  const runners = makeRunners()
  const now = 1_000_000
  const host: FakeHost = {
    ...testTurnPosturePort(),
    stageAttachment: createMemoryAttachmentStager(),
    binds: [],
    sent: [],
    envs: [],
    nativeAccount: overrides.nativeAccount ?? 'ok',
    historyItems: [],
    send: (msg) => {
      host.sent.push(msg)
    },
    snapshot: async () => testHarnessSnapshot(),
    engines: () => OWNER,
    turnChildEnv: ({ specEnv, credentialEnv, execEnv, envOverlay }) => ({
      env: { ...credentialEnv, ...specEnv, ...execEnv, ...envOverlay },
      stripEnv: [],
    }),
    assertNativeAccount: (_agent, accountId) => {
      if (host.nativeAccount !== 'ok' || !String(accountId).startsWith('native:')) {
        throw new Error('tool-less headless turn requires an exact native account fingerprint')
      }
    },
    sessionEnv: (input) => {
      const env = { HOME: '/test', PODIUM_RELAY: input.sessionId, AGENT: input.agent }
      host.envs.push(env)
      return env
    },
    durableLabel: (sessionId) => `podium-${sessionId}`,
    bindHeadlessSession: (sessionId, agentKind, cwd, resumeValue) => {
      host.binds.push({ sessionId, agentKind: String(agentKind), cwd, resumeValue })
    },
    readHistory: async () => ({
      items: host.historyItems.map((item) => ({ ...item, ts: new Date(now).toISOString() })),
      hasMore: false,
    }),
    archiveTranscript: async () => ({ path: '/tmp/claude-session.jsonl' }),
    readFileBytes: async () => new TextEncoder().encode('{"transcript":"bytes"}'),
    now: () => now,
  }
  const sessions = testSessions()
  const runtime = createHeadlessRuntime(host, sessions, runners)
  return { runtime, host, runners, sessions }
}

function makeSpec(harness = 'claude-code', extra: Partial<SessionSpec> = {}): SessionSpec {
  return {
    harness,
    ...testSessionTerms(),
    harnessContext: testHarnessContext({ kind: 'claude-code' }),
    selection: { auth: 'unknown', platform: 'linux', available: [] },
    workdir: '/repo',
    model: {},
    instructions: { supported: false, reason: 'test needs no instructions' },
    mcpServers: { supported: false, reason: 'test needs no MCP servers' },
    ...extra,
  }
}

/** Mirror the driver's digest computation exactly: turn-carried fields only. */
function digestFor(input: {
  text: string
  attachmentPaths?: string[]
  turnId: string
  sessionId: string
  accountId: string
  model?: string
  effort?: string
  allowedTools?: string[]
  permissionMode?: string
  toolPolicy?: 'none'
  mcpConfig?: string
  resumeValue?: string
  sessionUuid?: string
  structuredPermissions?: true
  timeoutMs?: number
}): string {
  return createHash('sha256')
    .update(
      canonicalHeadlessContractFacts({
        prompt: input.text,
        ...(input.attachmentPaths !== undefined ? { attachmentPaths: input.attachmentPaths } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.allowedTools !== undefined ? { allowedTools: [...input.allowedTools] } : {}),
        ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
        ...(input.toolPolicy !== undefined ? { toolPolicy: input.toolPolicy } : {}),
        ...(input.mcpConfig !== undefined ? { mcpConfig: input.mcpConfig } : {}),
        ...(input.resumeValue !== undefined ? { resumeValue: input.resumeValue } : {}),
        ...(input.sessionUuid !== undefined ? { sessionUuid: input.sessionUuid } : {}),
        ...(input.structuredPermissions !== undefined
          ? { structuredPermissions: input.structuredPermissions }
          : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        turnId: input.turnId,
        sessionId: input.sessionId,
        accountId: input.accountId,
      }),
    )
    .digest('hex')
}

function makeTurn(
  sessionId: SessionId,
  fields: {
    turnId?: string
    text?: string
    accountId?: string
    model?: string
    effort?: string
    allowedTools?: string[]
    permissionMode?: string
    toolPolicy?: 'none'
    mcpConfig?: string
    resumeValue?: string
    sessionUuid?: string
    structuredPermissions?: true
    timeoutMs?: number
    attachments?: AttachmentRef[]
    digest?: string
    posture?: SessionPosture
  } = {},
): TurnInput {
  const turnId = fields.turnId ?? 'turn-1'
  const text = fields.text ?? 'hello'
  const accountId = fields.accountId ?? ACCOUNT
  const requestDigest =
    fields.digest ??
    digestFor({
      text,
      turnId,
      sessionId,
      accountId,
      ...(fields.attachments !== undefined
        ? { attachmentPaths: fields.attachments.map((attachment) => attachment.path) }
        : {}),
      ...(fields.model !== undefined ? { model: fields.model } : {}),
      ...(fields.effort !== undefined ? { effort: fields.effort } : {}),
      ...(fields.allowedTools !== undefined ? { allowedTools: fields.allowedTools } : {}),
      ...(fields.permissionMode !== undefined ? { permissionMode: fields.permissionMode } : {}),
      ...(fields.toolPolicy !== undefined ? { toolPolicy: fields.toolPolicy } : {}),
      ...(fields.mcpConfig !== undefined ? { mcpConfig: fields.mcpConfig } : {}),
      ...(fields.resumeValue !== undefined ? { resumeValue: fields.resumeValue } : {}),
      ...(fields.sessionUuid !== undefined ? { sessionUuid: fields.sessionUuid } : {}),
      ...(fields.structuredPermissions !== undefined
        ? { structuredPermissions: fields.structuredPermissions }
        : {}),
      ...(fields.timeoutMs !== undefined ? { timeoutMs: fields.timeoutMs } : {}),
    })
  return {
    id: turnId,
    text,
    accountId,
    requestDigest,
    ...(fields.attachments !== undefined ? { attachments: fields.attachments } : {}),
    ...(fields.model !== undefined || fields.effort !== undefined
      ? {
          overrides: supported({
            ...(fields.model !== undefined ? { model: fields.model } : {}),
            ...(fields.effort !== undefined ? { effort: fields.effort } : {}),
          }),
        }
      : {}),
    // The old vendor-worded fields ride only as the facts the digest covers.
    ...(fields.allowedTools !== undefined ||
    fields.permissionMode !== undefined ||
    fields.structuredPermissions !== undefined
      ? {
          legacyTerms: {
            ...(fields.allowedTools !== undefined ? { allowedTools: fields.allowedTools } : {}),
            ...(fields.permissionMode !== undefined
              ? { permissionMode: fields.permissionMode }
              : {}),
            ...(fields.structuredPermissions !== undefined
              ? { structuredPermissions: fields.structuredPermissions }
              : {}),
          },
        }
      : {}),
    ...(fields.posture !== undefined ? { posture: fields.posture } : {}),
    ...(fields.toolPolicy !== undefined ? { toolPolicy: fields.toolPolicy } : {}),
    ...(fields.mcpConfig !== undefined ? { mcpConfig: fields.mcpConfig } : {}),
    ...(fields.resumeValue !== undefined ? { resumeValue: fields.resumeValue } : {}),
    ...(fields.sessionUuid !== undefined ? { sessionUuid: fields.sessionUuid } : {}),
    ...(fields.timeoutMs !== undefined ? { timeoutMs: fields.timeoutMs } : {}),
  }
}

async function createHandle(
  runtime: HeadlessRuntime,
  harness = 'claude-code',
  extra: Partial<SessionSpec> = {},
): Promise<{ handle: AgentSessionHandle; sessionId: SessionId }> {
  const handle = await runtime.driverFor(harness).create(makeSpec(harness, extra))
  return { handle, sessionId: handle.binding.sessionId }
}

async function takeEvents(handle: AgentSessionHandle): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = []
  const end = (await handle.snapshot()).cursor.components.seq
  const iterator = handle.events('bootstrap')[Symbol.asyncIterator]()
  try {
    while (out.at(-1)?.cursor.components.seq !== end) {
      const next = await iterator.next()
      if (next.done) break
      out.push(next.value)
    }
  } finally {
    await iterator.return?.()
  }
  return out
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

// ---------------------------------------------------------------------------
// Binding and capabilities
// ---------------------------------------------------------------------------

describe('headless driver identity', () => {
  it('creates a session behind a headless server-family binding', async () => {
    const { runtime, sessions } = makeRuntime()
    const { handle, sessionId } = await createHandle(runtime)
    try {
      expect(handle.binding).toMatchObject({
        sessionId,
        driver: 'headless',
        family: 'server',
        harness: 'claude-code',
        workdir: '/repo',
        resume: null,
      })
      expect(handle.binding.process.key).toBe(`podium-${sessionId}`)
      // THE ENTRY OWNS THE HANDLE (POD-4512): what `register` indexed in its
      // own map is the same object the session holds, and the same object the
      // runtime answers for the session.
      expect(sessions.get(sessionId)).toBe(handle)
      expect(runtime.handleFor(sessionId)).toBe(handle)
      expect(runtime.bindings()).toHaveLength(1)
    } finally {
      runtime.dispose()
    }
  })

  it('declares send, interrupt, history and next-turn configure', () => {
    const capabilities = headlessCapabilities('claude-code')
    expect(capabilities.send.native).toContain('when-ready')
    expect(capabilities.send.proof).toContain('protocol-ack')
    expect(capabilities.send.mayReturnUnverified).toBe(false)
    expect(capabilities.interrupt.fenceOnProviderConfirmation).toBe(false)
    expect(capabilities.transcript).toMatchObject({ supported: true })
    expect(capabilities.configure).toMatchObject({
      supported: true,
      value: { effective: 'next-turn' },
    })
    expect(capabilities.interactions).toMatchObject({ supported: true })
    expect(capabilities.staging).toMatchObject({
      supported: true,
      value: { kinds: ['image', 'file'], promptForm: 'path-text' },
    })
    expect(capabilities.attach).toMatchObject({ supported: false })
  })

  it('declares per-harness permission and archive gaps', () => {
    // claude-code opens SDK permission asks and ships a locatable transcript.
    expect(headlessCapabilities('claude-code').interactions).toMatchObject({ supported: true })
    expect(headlessCapabilities('claude-code').archive).toMatchObject({ supported: true })
    // codex archives but never asks: no SDK callback on the exec driver.
    expect(headlessCapabilities('codex').interactions).toMatchObject({ supported: false })
    expect(headlessCapabilities('codex').archive).toMatchObject({ supported: true })
    // grok declares neither a permission channel nor a handoff transcript.
    expect(headlessCapabilities('grok').interactions).toMatchObject({ supported: false })
    expect(headlessCapabilities('grok').archive).toMatchObject({ supported: false })
  })

  it('accepts Cursor native model variants and validates configuration', async () => {
    const { runtime } = makeRuntime()
    try {
      const { handle } = await createHandle(runtime, 'cursor')
      const declared = headlessCapabilities('cursor').configure
      expect(declared).toMatchObject({
        supported: true,
        value: { fields: ['model', 'effort', 'permissionMode'] },
      })
      expect(
        await handle.configure({ model: 'claude-opus-thinking-high', effort: 'high' }),
      ).toEqual({ ok: true })
      expect(await handle.configure({ effort: 'not an effort' })).toMatchObject({
        reason: 'invalid_value',
      })
      expect(await handle.configure({})).toMatchObject({ reason: 'invalid_value' })
      expect(await handle.configure({ model: 'not a model' })).toMatchObject({
        reason: 'invalid_value',
      })
      expect(await handle.configure({ model: 'auto' })).toEqual({ ok: true })
    } finally {
      runtime.dispose()
    }
  })

  it('agrees with the contract catalog on configure fields and attach kinds', async () => {
    const { attachKindsForDriver, configureFieldsForDriver } = await import(
      '@podium/harness/driver/host'
    )
    // The catalog derives every other driver from its own capabilities(); the
    // headless declaration lives daemon-side, so this test holds the pairing
    // from the side that can see both.
    expect(configureFieldsForDriver('headless')).toEqual(
      expect.arrayContaining(['model', 'effort', 'permissionMode']),
    )
    expect(attachKindsForDriver('headless')).toEqual([])
  })

  it('refuses to create a harness this build cannot drive headlessly', async () => {
    const { runtime } = makeRuntime()
    try {
      await expect(runtime.driverFor('shell').create(makeSpec('shell'))).rejects.toThrow()
    } finally {
      runtime.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Posture (POD-6858 Task 9)
// ---------------------------------------------------------------------------

describe('a headless turn runs on the posture its frame states', () => {
  it('runs a Cursor turn stated autonomous with --auto-review, whatever the old permissionMode says', async () => {
    // The interim gap POD-6872 left: the old frame's `permissionMode: 'auto'`
    // read as a native Cursor mode that does not exist, so the turn lost
    // --auto-review. The posture on the frame is what the launch reads.
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime, 'cursor', {
        harnessContext: testHarnessContext({ kind: 'cursor' }),
      })
      const receipt = await handle.send(
        makeTurn(sessionId, {
          accountId: 'native:cursor:fp-1',
          sessionUuid: 'chat-1',
          permissionMode: 'auto',
          posture: { mode: 'autonomous' },
        }),
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt.outcome).toBe('accepted')
      const spec = runners.turns[0]?.spec
      expect(spec?.launchPosture.posture).toEqual({ mode: 'autonomous' })
      const invocation = composeHeadlessInvocation(spec!, testHarnessSnapshot(), {
        isRoot: false,
      })
      expect(invocation.command.args).toContain('--auto-review')
      expect(invocation.command.terms.requestedMode).toBe('auto-review')
    } finally {
      runtime.dispose()
    }
  })

  it('runs a turn that states no posture on the session posture', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const receipt = await handle.send(makeTurn(sessionId), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(receipt.outcome).toBe('accepted')
      expect(runners.turns[0]?.spec.launchPosture.posture).toEqual(DEFAULT_SESSION_POSTURE)
    } finally {
      runtime.dispose()
    }
  })

  it('verifies the digest over the old fields the server minted it on, not over posture', async () => {
    // An older daemon strips `posture` before it recomputes the digest, so
    // the server never puts it there: a posture beside an unchanged digest
    // verifies.
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const receipt = await handle.send(
        makeTurn(sessionId, {
          permissionMode: 'auto',
          allowedTools: ['mcp__podium__issue_list'],
          posture: { mode: 'supervised' },
        }),
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt.outcome).toBe('accepted')
      expect(runners.turns).toHaveLength(1)
    } finally {
      runtime.dispose()
    }
  })

  it('routes a supervised Claude turn through the permission channel, so its asks reach chat', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const receipt = await handle.send(
        makeTurn(sessionId, { turnId: 'supervised-1', posture: { mode: 'supervised' } }),
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt.outcome).toBe('accepted')
      expect(runners.turns[0]?.spec).toMatchObject({ structuredPermissions: true })
      expect(typeof runners.turns[0]?.onPermission).toBe('function')
    } finally {
      runtime.dispose()
    }
  })

  it('runs an autonomous Claude turn without the permission channel', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(makeTurn(sessionId, { posture: { mode: 'autonomous' } }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(runners.turns[0]?.spec).not.toHaveProperty('structuredPermissions')
      expect(runners.turns[0]?.onPermission).toBeUndefined()
    } finally {
      runtime.dispose()
    }
  })

  it('runs a supervised Codex turn rather than refusing it: its posture section reports what it cannot do', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime, 'codex')
      const receipt = await handle.send(
        makeTurn(sessionId, {
          accountId: 'native:codex:fp-1',
          posture: { mode: 'supervised' },
        }),
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt.outcome).toBe('accepted')
      expect(runners.turns[0]?.spec).not.toHaveProperty('structuredPermissions')
    } finally {
      runtime.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

describe('headless dispatch', () => {
  it('forwards per-turn fields onto the runner spec', async () => {
    const { runtime, host, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const input = makeTurn(sessionId, {
        posture: { mode: { native: 'plan' } },
        mcpConfig: '{"mcpServers":{}}',
        resumeValue: 'harness-9',
        sessionUuid: 'uuid-9',
        model: 'sonnet',
        effort: 'high',
      })
      const receipt = await handle.send(input, { origin: 'system', delivery: 'when-ready' })
      expect(receipt).toMatchObject({
        outcome: 'accepted',
        turnEpoch: 1,
        deliveredAs: 'when-ready',
      })
      expect(runners.turns).toHaveLength(1)
      const spec = runners.turns[0]?.spec
      expect(spec).toMatchObject({
        agent: 'claude-code',
        accountId: ACCOUNT,
        cwd: '/repo',
        prompt: 'hello',
        mcpConfig: '{"mcpServers":{}}',
        resumeValue: 'harness-9',
        sessionUuid: 'uuid-9',
        model: 'sonnet',
        effort: 'high',
        durableLabel: `podium-${sessionId}`,
      })
      expect(spec?.launchPosture.posture).toEqual({ mode: { native: 'plan' } })
      expect(spec?.env).toMatchObject({ HOME: '/test' })
      expect(host.envs).toHaveLength(1)
    } finally {
      runtime.dispose()
    }
  })

  it('resolves session-sticky defaults under per-turn winners', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime, 'claude-code', {
        posture: { mode: 'supervised' },
        executablePath: '/opt/claude',
      })
      await handle.configure({ model: 'opus', effort: 'max' })
      const input = makeTurn(sessionId, { posture: { mode: { native: 'acceptEdits' } } })
      const receipt = await handle.send(input, { origin: 'system', delivery: 'when-ready' })
      expect(receipt.outcome).toBe('accepted')
      expect(runners.turns[0]?.spec).toMatchObject({
        model: 'opus',
        effort: 'max',
        executablePath: '/opt/claude',
      })
      // The turn's posture wins over the session's.
      expect(runners.turns[0]?.spec.launchPosture.posture).toEqual({
        mode: { native: 'acceptEdits' },
      })
    } finally {
      runtime.dispose()
    }
  })

  it('carries an account-defined OpenCode variant through configuration to the next turn', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime, 'opencode')
      expect(await handle.configure({ model: 'test/model', effort: 'deep-thinking' })).toEqual({
        ok: true,
      })
      await handle.send(makeTurn(sessionId, { accountId: 'native:opencode:fp-1' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(runners.turns[0]?.spec).toMatchObject({ model: 'test/model', effort: 'deep-thinking' })
    } finally {
      runtime.dispose()
    }
  })

  it('refuses creation prompts at the session level', async () => {
    const { runtime } = makeRuntime()
    try {
      await expect(
        runtime
          .driverFor('claude-code')
          .create({ ...makeSpec('claude-code'), initialPrompt: 'hi' }),
      ).rejects.toMatchObject({ refusal: { reason: 'unsupported' } })
    } finally {
      runtime.dispose()
    }
  })

  it('reports dispatch failures as not-running without consuming an epoch', async () => {
    const runners = makeRunners()
    let calls = 0
    const failing: HeadlessDriverRunners & { turns: FakeTurn[] } = {
      ...runners,
      runTurn: (deps, input) => {
        calls += 1
        // First dispatch throws; the retry below must take over the same epoch.
        if (calls === 1) throw new Error('spawn ENOENT')
        return runners.runTurn(deps, input)
      },
    }
    const now = 1_000_000
    const host: FakeHost = {
      ...testTurnPosturePort(),
      stageAttachment: createMemoryAttachmentStager(),
      binds: [],
      sent: [],
      envs: [],
      nativeAccount: 'ok',
      historyItems: [],
      send: () => {},
      snapshot: async () => testHarnessSnapshot(),
      engines: () => OWNER,
      turnChildEnv: () => ({ env: {}, stripEnv: [] }),
      assertNativeAccount: () => {},
      sessionEnv: () => ({}),
      durableLabel: (sessionId) => `podium-${sessionId}`,
      bindHeadlessSession: () => {},
      readHistory: async () => ({ items: [], hasMore: false }),
      archiveTranscript: async () => ({ path: '/tmp/claude-session.jsonl' }),
      readFileBytes: async () => new TextEncoder().encode('{"transcript":"bytes"}'),
      now: () => now,
    }
    const runtime = createHeadlessRuntime(host, testSessions(), failing)
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const refused = await handle.send(makeTurn(sessionId, { turnId: 'x1' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(refused).toMatchObject({
        outcome: 'refused',
        refusal: { reason: 'not_running', detail: expect.stringContaining('ENOENT') },
      })
      expect(calls).toBe(1)
      // The failed dispatch rewound its claimed epoch: the retry opens epoch 1.
      const retry = await handle.send(makeTurn(sessionId, { turnId: 'x2' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(retry).toMatchObject({ outcome: 'accepted', turnEpoch: 1 })
      expect(calls).toBe(2)
    } finally {
      runtime.dispose()
    }
  })

  it('a retract of a row already running as a turn is too late and stops nothing', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const input = { ...makeTurn(sessionId, { turnId: 'rowed' }), rowId: 'row-1' }
      await handle.send(input, { origin: 'system', delivery: 'when-ready' })
      expect(await handle.cancelDelivery?.('row-other')).toMatchObject({ reason: 'not_running' })
      expect(await handle.cancelDelivery?.('row-1')).toMatchObject({
        reason: 'busy',
        tooLate: 'delivered',
      })
      expect(runners.turns[0]?.interrupted).toBe(false)
    } finally {
      runtime.dispose()
    }
  })

  it('completes a turn with done verdict, resume learning and one bind', async () => {
    const { runtime, host, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const receipt = await handle.send(makeTurn(sessionId), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(receipt.outcome).toBe('accepted')
      runners.turns[0]?.emit({ kind: 'status', status: 'running', harnessSessionId: 'harness-1' })
      runners.turns[0]?.resolve({ harnessSessionId: 'harness-1', output: 'done' })
      await flush()
      const events = await takeEvents(handle)
      expect(events.map((event) => (event.t === 'turn' ? event.ev.ev : event.t))).toContain(
        'completed',
      )
      const terminal = events.find((event) => event.t === 'turn' && event.ev.ev !== 'started')
      expect(terminal).toMatchObject({ ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } })
      expect(handle.binding.resume).toMatchObject({ value: 'harness-1' })
      expect(host.binds.filter((bind) => bind.resumeValue === 'harness-1')).toHaveLength(1)
      expect((await handle.state()).phase).toBe('idle')
    } finally {
      runtime.dispose()
    }
  })

  it('streams partial text as offset fragments under the record identity, never as complete items', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const release = await handle.watch('fine')
      await handle.send(makeTurn(sessionId), { origin: 'system', delivery: 'when-ready' })
      runners.turns[0]?.emit({ kind: 'partial-text', text: 'half', itemHint: 'm-1' })
      runners.turns[0]?.emit({ kind: 'partial-text', text: 'half done', itemHint: 'm-1' })
      runners.turns[0]?.resolve({ harnessSessionId: 'harness-1', output: 'half done' })
      await flush()
      const events = await takeEvents(handle)
      const fragments = events.flatMap((event) =>
        event.t === 'item' && event.item.kind === 'delta' ? [event.item] : [],
      )
      expect(fragments).toEqual([
        { kind: 'delta', itemId: 'm-1', offset: 0, textDelta: 'half' },
        { kind: 'delta', itemId: 'm-1', offset: 4, textDelta: ' done' },
      ])
      expect(events.some((event) => event.t === 'item' && event.item.kind === 'complete')).toBe(
        false,
      )
      release()
    } finally {
      runtime.dispose()
    }
  })

  it('sends the text still being written again as one snapshot, and the next fragment continues it (POD-9051)', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(makeTurn(sessionId), { origin: 'system', delivery: 'when-ready' })
      // Written while nobody watched: kept, not sent.
      runners.turns[0]?.emit({ kind: 'partial-text', text: 'one ', itemHint: 'm-1' })
      runners.turns[0]?.emit({ kind: 'partial-text', text: 'one two ', itemHint: 'm-1' })
      const release = await handle.watch('fine')
      runners.turns[0]?.emit({ kind: 'partial-text', text: 'one two three', itemHint: 'm-1' })
      handle.resendInProgress?.()
      runners.turns[0]?.emit({ kind: 'partial-text', text: 'one two three four', itemHint: 'm-1' })
      await flush()
      const fragments = (await takeEvents(handle)).flatMap((event) =>
        event.t === 'item' && event.item.kind === 'delta' ? [event.item] : [],
      )
      expect(fragments).toEqual([
        { kind: 'delta', itemId: 'm-1', offset: 8, textDelta: 'three' },
        { kind: 'delta', itemId: 'm-1', offset: 0, textDelta: 'one two three' },
        { kind: 'delta', itemId: 'm-1', offset: 13, textDelta: ' four' },
      ])
      release()
    } finally {
      runtime.dispose()
    }
  })

  it('runs every turn through the hosted runner with the full turn identity and the session owner', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const input = makeTurn(sessionId, { turnId: 'd-turn' })
      const receipt = await handle.send(input, {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(receipt.outcome).toBe('accepted')
      expect(runners.turns).toHaveLength(1)
      expect(runners.turns[0]?.identity).toEqual({
        sessionId,
        turnId: 'd-turn',
        requestDigest: input.requestDigest,
        accountId: ACCOUNT,
      })
      // The session layer's owner is the only process door the turn gets, and
      // the child env comes from the daemon's composition, not the family.
      expect(runners.turns[0]?.deps.owner).toBe(OWNER)
      expect(runners.turns[0]?.deps.childEnv({ execEnv: { K: 'v' } }).env).toMatchObject({
        HOME: '/test',
        K: 'v',
      })
    } finally {
      runtime.dispose()
    }
  })

  it('hands the turn’s managed credential to the child env, outside the digest (POD-6733)', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      // The digest is minted without the env: a credential is not turn identity.
      const input = {
        ...makeTurn(sessionId, { turnId: 'cred-turn' }),
        env: { ANTHROPIC_API_KEY: 'sk-chosen' },
      }
      const receipt = await handle.send(input, { origin: 'system', delivery: 'when-ready' })
      expect(receipt.outcome).toBe('accepted')
      expect(runners.turns[0]?.deps.childEnv({}).env).toMatchObject({
        ANTHROPIC_API_KEY: 'sk-chosen',
      })
      expect(JSON.stringify(runners.turns[0]?.spec)).not.toContain('sk-chosen')
      expect(runners.turns[0]?.spec.credentialVariables).toEqual(['ANTHROPIC_API_KEY'])
    } finally {
      runtime.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Fences (each armed: neutering the guard dispatches, and the test goes red)
// ---------------------------------------------------------------------------

describe('headless fences', () => {
  it('refuses a digest mismatch before dispatch', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const receipt = await handle.send(makeTurn(sessionId, { digest: 'b'.repeat(64) }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(receipt).toMatchObject({
        outcome: 'refused',
        refusal: { reason: 'invalid_value', detail: expect.stringContaining('digest') },
      })
      expect(runners.turns).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('refuses when turn identity is missing', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const full = makeTurn(sessionId)
      for (const missing of ['id', 'requestDigest', 'accountId'] as const) {
        const input = { ...full }
        delete input[missing]
        const receipt = await handle.send(input, { origin: 'system', delivery: 'when-ready' })
        // The presence fence answers, not the digest fence: neutering this
        // check must change the detail, not just the refusal.
        expect(receipt).toMatchObject({
          outcome: 'refused',
          refusal: { reason: 'invalid_value', detail: expect.stringContaining('requires') },
        })
      }
      expect(runners.turns).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('binds changed per-turn fields into the digest', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      // Minted for one tool set, delivered with another: the facts changed, so
      // the digest must refuse rather than run the wrong policy.
      const input = makeTurn(sessionId, { allowedTools: ['Read'] })
      const receipt = await handle.send(
        { ...input, legacyTerms: { allowedTools: ['Bash'] } },
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt).toMatchObject({ outcome: 'refused', refusal: { reason: 'invalid_value' } })
      expect(runners.turns).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('puts staged attachments ahead of the prompt as paths (POD-6093)', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const zip = await handle.stageAttachment({
        bytes: new Uint8Array([1]),
        filename: 'bundle.zip',
        mediaType: 'application/zip',
      })
      const png = await handle.stageAttachment({
        bytes: new Uint8Array([2]),
        filename: 'shot.png',
        mediaType: 'image/png',
      })
      if ('reason' in zip || 'reason' in png) throw new Error('staging refused')
      const receipt = await handle.send(
        makeTurn(sessionId, { text: 'what is in these?', attachments: [zip, png] }),
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt).not.toMatchObject({ outcome: 'refused' })
      expect(runners.turns[0]?.spec.prompt).toBe(`${zip.path}\n${png.path}\nwhat is in these?`)
    } finally {
      runtime.dispose()
    }
  })

  it('binds attachments into the digest: one minted without them refuses (POD-6093)', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const zip = await handle.stageAttachment({
        bytes: new Uint8Array([1]),
        filename: 'bundle.zip',
        mediaType: 'application/zip',
      })
      if ('reason' in zip) throw new Error('staging refused')
      const receipt = await handle.send(
        { ...makeTurn(sessionId), attachments: [zip] },
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt).toMatchObject({ outcome: 'refused', refusal: { reason: 'invalid_value' } })
      expect(runners.turns).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('refuses toolPolicy none where the harness cannot enforce it', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime, 'codex')
      const receipt = await handle.send(
        makeTurn(sessionId, { toolPolicy: 'none', accountId: 'native:codex:fp-1' }),
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt).toMatchObject({
        outcome: 'refused',
        refusal: { reason: 'invalid_value', detail: expect.stringContaining('cannot enforce') },
      })
      expect(runners.turns).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('refuses tool-less turns without the exact native account', async () => {
    const { runtime, runners } = makeRuntime({ nativeAccount: 'mismatch' })
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const receipt = await handle.send(makeTurn(sessionId, { toolPolicy: 'none' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(receipt).toMatchObject({ outcome: 'refused', refusal: { reason: 'invalid_value' } })
      expect(runners.turns).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('rewires the same turn without rerun and refuses collisions', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const first = await handle.send(makeTurn(sessionId, { turnId: 't' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(first).toMatchObject({ outcome: 'accepted', turnEpoch: 1 })
      const replay = await handle.send(makeTurn(sessionId, { turnId: 't' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(replay).toMatchObject({ outcome: 'accepted', turnEpoch: 1 })
      expect(runners.turns).toHaveLength(1)
      // Same turnId, different identity: never a reuse.
      const clash = await handle.send(makeTurn(sessionId, { turnId: 't', text: 'changed' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(clash).toMatchObject({
        outcome: 'refused',
        refusal: { reason: 'invalid_value', detail: expect.stringContaining('identity mismatch') },
      })
      // A different turn while one is open is busy, never a queue.
      const busy = await handle.send(makeTurn(sessionId, { turnId: 't2' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(busy).toMatchObject({ outcome: 'refused', refusal: { reason: 'busy' } })
      expect(runners.turns).toHaveLength(1)
    } finally {
      runtime.dispose()
    }
  })

  it('binds the old structuredPermissions fact into the digest', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      // Minted unstructured, delivered structured: the facts changed, so the
      // digest must refuse rather than run the wrong permission posture.
      const input = makeTurn(sessionId, { turnId: 'perm-digest' })
      const receipt = await handle.send(
        { ...input, legacyTerms: { structuredPermissions: true as const } },
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt).toMatchObject({ outcome: 'refused', refusal: { reason: 'invalid_value' } })
      expect(runners.turns).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('routes structured claude turns through the same hosted runner, with the permission hook', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      const receipt = await handle.send(
        makeTurn(sessionId, { turnId: 'perm-sdk', posture: { mode: 'supervised' } }),
        { origin: 'system', delivery: 'when-ready' },
      )
      expect(receipt).toMatchObject({ outcome: 'accepted', turnEpoch: 1 })
      expect(runners.turns).toHaveLength(1)
      // One door for every turn: a structured turn is a hosted turn too, and
      // only the permission hook tells it apart.
      expect(runners.turns[0]?.deps.owner).toBe(OWNER)
      expect(runners.turns[0]?.spec).toMatchObject({ structuredPermissions: true })
      expect(typeof runners.turns[0]?.onPermission).toBe('function')
    } finally {
      runtime.dispose()
    }
  })

  it('refuses non-write deliveries', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      for (const delivery of ['steer', 'queue', 'at-boundary'] as const) {
        expect(
          await handle.send(makeTurn(sessionId), { origin: 'system', delivery }),
        ).toMatchObject({ outcome: 'refused', refusal: { reason: 'unsupported' } })
      }
      expect(runners.turns).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Interrupt, failure mapping, lifecycle
// ---------------------------------------------------------------------------

describe('headless turn endings', () => {
  it('reports an interrupted turn as completed/interrupted', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(makeTurn(sessionId), { origin: 'system', delivery: 'when-ready' })
      await handle.interrupt()
      expect(runners.turns[0]?.interrupted).toBe(true)
      runners.turns[0]?.reject(new Error('turn interrupted'))
      await flush()
      const events = await takeEvents(handle)
      expect(events.at(-1)).toMatchObject({
        t: 'turn',
        ev: { ev: 'completed', turnEpoch: 1, verdict: 'interrupted' },
      })
      expect(await handle.state()).toMatchObject({ phase: 'idle', idle: { kind: 'interrupted' } })
    } finally {
      runtime.dispose()
    }
  })

  it('reports an externally fenced turn as completed/interrupted', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(makeTurn(sessionId), { origin: 'system', delivery: 'when-ready' })
      // No interrupt() call: the fence arrived outside this driver (a runner
      // reporting its own interruption), and only the message arm may claim it.
      runners.turns[0]?.reject(new Error('turn interrupted'))
      await flush()
      const events = await takeEvents(handle)
      expect(events.at(-1)).toMatchObject({
        t: 'turn',
        ev: { ev: 'completed', turnEpoch: 1, verdict: 'interrupted' },
      })
    } finally {
      runtime.dispose()
    }
  })

  it('maps timeouts to retryable failures and provider errors to fatal ones', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(makeTurn(sessionId, { turnId: 'slow' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      runners.turns[0]?.reject(new Error('turn timed out'))
      await flush()
      const slow = await takeEvents(handle)
      expect(slow.at(-1)).toMatchObject({
        t: 'turn',
        ev: { ev: 'failed', reason: 'timeout', disposition: 'retryable' },
      })
      await handle.send(makeTurn(sessionId, { turnId: 'bad' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      runners.turns[1]?.reject(new Error('provider exploded'))
      await flush()
      const bad = await takeEvents(handle)
      expect(bad.at(-1)).toMatchObject({
        t: 'turn',
        ev: { ev: 'failed', reason: 'provider-error', disposition: 'fatal' },
      })
      expect(await handle.state()).toMatchObject({ phase: 'errored' })
    } finally {
      runtime.dispose()
    }
  })

  it('binds the harness session even when the turn fails', async () => {
    const { runtime, host, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(makeTurn(sessionId), { origin: 'system', delivery: 'when-ready' })
      const { HeadlessTurnError } = await import('./types.js')
      runners.turns[0]?.reject(new HeadlessTurnError('crashed mid-turn', 'orphan-1'))
      await flush()
      expect(host.binds.filter((bind) => bind.resumeValue === 'orphan-1')).toHaveLength(1)
      expect(handle.binding.resume).toMatchObject({ value: 'orphan-1' })
    } finally {
      runtime.dispose()
    }
  })

  it('fences the live turn first on interrupt delivery, then sends', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(makeTurn(sessionId, { turnId: 'first' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      const receipt = await handle.send(makeTurn(sessionId, { turnId: 'second' }), {
        origin: 'system',
        delivery: 'interrupt',
      })
      expect(receipt).toMatchObject({ outcome: 'accepted', turnEpoch: 2 })
      expect(runners.turns[0]?.interrupted).toBe(true)
      expect(runners.turns).toHaveLength(2)
      // A generic kill error, not the 'turn interrupted' string: only the
      // interrupt flag earned by the delivery above may report it as fenced.
      runners.turns[0]?.reject(new Error('signal: killed'))
      runners.turns[1]?.resolve({ harnessSessionId: 'h-2', output: 'second' })
      await flush()
      const events = await takeEvents(handle)
      const terminals = events.filter((event) => event.t === 'turn' && event.ev.ev !== 'started')
      expect(terminals).toMatchObject([
        { ev: { ev: 'completed', turnEpoch: 1, verdict: 'interrupted' } },
        { ev: { ev: 'completed', turnEpoch: 2, verdict: 'done' } },
      ])
    } finally {
      runtime.dispose()
    }
  })

  it('stops and kills end the session and refuse further sends', async () => {
    const { runtime } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.stop()
      expect(await handle.state()).toMatchObject({ phase: 'ended' })
      expect(
        await handle.send(makeTurn(sessionId, { turnId: 'late' }), {
          origin: 'system',
          delivery: 'when-ready',
        }),
      ).toMatchObject({ outcome: 'refused', refusal: { reason: 'not_running' } })
      const events = await takeEvents(handle)
      expect(events.at(-1)).toMatchObject({ t: 'process', ev: { ev: 'exited' } })
    } finally {
      runtime.dispose()
    }
  })

  it('hibernates only with a resume ref and an idle session', async () => {
    const { runtime } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      expect(await handle.hibernate()).toMatchObject({ reason: 'no_resume_ref' })
      await handle.send(makeTurn(sessionId), { origin: 'system', delivery: 'when-ready' })
      // No resume yet and a turn running: still refused, never a loss.
      expect(await handle.hibernate()).toMatchObject({ reason: 'no_resume_ref' })
      const resumed = await runtime.resumeWithId(
        asSessionId('headless-hib-1'),
        { kind: 'claude-session', value: 'h-hib' },
        makeSpec('claude-code'),
      )
      await resumed.send(makeTurn(asSessionId('headless-hib-1'), { turnId: 'run' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      expect(await resumed.hibernate()).toMatchObject({ reason: 'busy' })
    } finally {
      runtime.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// History, resume, adopt, ack
// ---------------------------------------------------------------------------

/** A surviving host, with ring replay and an exclusive writer, but no real processes. */
function heldTurnOwner(marker: string, leaseAvailable = true) {
  const signals: number[] = []
  const leases: boolean[] = []
  const readers = new Set<{
    attachment: EngineAttachment
    data: Set<(seq: bigint, data: Buffer) => void>
    exit: Set<(code: number, signal: number) => void>
  }>()
  let writer: EngineAttachment | undefined
  let alive = true
  const finish = (output = '', signal = 0): void => {
    alive = false
    for (const reader of [...readers]) {
      if (output)
        for (const cb of reader.data) cb(BigInt(Buffer.byteLength(marker)), Buffer.from(output))
      for (const cb of reader.exit) cb(0, signal)
    }
  }
  const startEngine = vi.fn(async () => {
    throw new Error('an adopted turn must never be started again')
  })
  const owner: EngineProcessOwner = {
    startEngine,
    reattachEngine: async () => {
      const lease = leaseAvailable && !writer
      leases.push(lease)
      const data = new Set<(seq: bigint, data: Buffer) => void>()
      const exit = new Set<(code: number, signal: number) => void>()
      const attachment: EngineAttachment = {
        ready: Promise.resolve({ lease }),
        connection: {
          onData(cb) {
            data.add(cb)
            void Promise.resolve().then(() => {
              if (data.has(cb)) cb(0n, Buffer.from(marker))
            })
            return () => data.delete(cb)
          },
          onExit(cb) {
            exit.add(cb)
            return () => exit.delete(cb)
          },
          signal(signum) {
            if (attachment !== writer || !alive) return
            signals.push(signum)
            if (signum === 9) finish('', signum)
          },
        },
        dispose() {
          data.clear()
          exit.clear()
          readers.delete(reader)
          if (writer === attachment) writer = undefined
        },
      }
      const reader = { attachment, data, exit }
      readers.add(reader)
      if (lease) writer = attachment
      return { attachment }
    },
    engineAlive: async () => alive,
    destroyEngine: vi.fn(async () => {}),
  }
  return { owner, signals, leases, startEngine, finish, alive: () => alive }
}

describe('an adopted headless child without another send', () => {
  const runtimes: HeadlessRuntime[] = []
  afterEach(() => {
    for (const runtime of runtimes.splice(0)) runtime.dispose()
    vi.useRealTimers()
  })

  async function adopt(options: {
    budget: number | null | undefined
    ageMs?: number
    rawMarker?: string
    lease?: boolean
    fakeTurns?: boolean
  }) {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(1_000_000)
    const sessionId = asSessionId('headless-orphan')
    const input = makeTurn(sessionId, {
      accountId: 'native:grok:fp-1',
      sessionUuid: 'pinned-orphan',
      ...(typeof options.budget === 'number' ? { timeoutMs: options.budget } : {}),
    })
    const held = heldTurnOwner(
      options.rawMarker ??
        `${encodeTurnMarker({
          phase: 'turn',
          identityHash: turnIdentityHash({
            sessionId,
            turnId: input.id ?? '',
            requestDigest: input.requestDigest ?? '',
            accountId: asAccountId(input.accountId ?? ''),
          }),
          createdAt: Date.now() - (options.ageMs ?? 40_000),
          pinnedSessionId: 'pinned-orphan',
          ...(options.budget !== undefined ? { timeoutMs: options.budget } : {}),
        })}\n`,
      options.lease,
    )
    const { host } = makeRuntime()
    host.engines = () => held.owner
    host.now = () => Date.now()
    const runtime = createHeadlessRuntime(
      host,
      testSessions(),
      options.fakeTurns ? makeRunners() : undefined,
    )
    runtimes.push(runtime)
    const handle = await runtime.adopt({
      sessionId,
      driver: 'headless',
      family: 'server',
      harness: 'grok',
      workdir: '/repo',
      resume: null,
      process: { key: `podium-${sessionId}` },
      bindingVersion: 1,
    })
    return { runtime, handle, input, held, sessionId }
  }

  it('re-arms the original deadline at adoption and kills a stubborn child after five seconds', async () => {
    const { held } = await adopt({ budget: 60_000 })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(held.signals).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(held.signals).toEqual([15])
    expect(held.alive()).toBe(true)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(held.signals).toEqual([15])
    await vi.advanceTimersByTimeAsync(1)
    expect(held.signals).toEqual([15, 9])
    expect(held.alive()).toBe(false)
    expect(held.startEngine).not.toHaveBeenCalled()
  })

  it('expires an already overdue turn immediately, rather than granting another full budget', async () => {
    const { held } = await adopt({ budget: 60_000, ageMs: 120_000 })
    expect(held.signals).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(held.signals).toEqual([15])
  })

  it('honours an explicitly unbounded turn after adoption', async () => {
    const { held } = await adopt({ budget: null })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(held.signals).toEqual([])
    expect(held.alive()).toBe(true)
    expect(held.startEngine).not.toHaveBeenCalled()
  })

  it('gives a legacy marker a fresh ten-minute budget regardless of its original age', async () => {
    const { held } = await adopt({ budget: undefined, ageMs: 3_600_000 })
    await vi.advanceTimersByTimeAsync(599_999)
    expect(held.signals).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(held.signals).toEqual([15])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(held.alive()).toBe(false)
  })

  it('sends what the harness wrote after the read-on, and no history, from the first window (POD-9259)', async () => {
    const { runtime, handle, sessionId } = await adopt({ budget: null, fakeTurns: true })
    const item = (n: number) => ({
      id: `item-${n}`,
      role: 'assistant' as const,
      text: `item ${n}`,
    })
    // The session's source was empty when it came back.
    expect(await handle.readOn?.({ kind: 'start' })).toMatchObject({ kind: 'read', items: 0 })
    runtime.observeTranscript(sessionId, [item(0), item(1)], true)
    const sent = (await takeEvents(handle)).flatMap((event) =>
      event.t === 'item' && event.item.kind === 'complete' ? [event.item.item.id] : [],
    )
    expect(sent).toEqual(['item-0', 'item-1'])
  })

  it('allows a new turn after an explicitly unbounded adopted child finishes', async () => {
    const { handle, held, sessionId } = await adopt({ budget: null, fakeTurns: true })
    held.finish()
    await vi.advanceTimersByTimeAsync(0)
    const receipt = await handle.send(
      makeTurn(sessionId, { accountId: 'native:grok:fp-1', turnId: 'next-turn' }),
      { origin: 'system', delivery: 'when-ready' },
    )
    expect(receipt).toMatchObject({ outcome: 'accepted' })
    expect(held.signals).toEqual([])
  })

  it('hands a same-identity send the writer, replays its result and cancels the adoption guard', async () => {
    const { handle, held, input } = await adopt({ budget: 60_000 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await handle.send(input, { origin: 'system', delivery: 'when-ready' })).toMatchObject({
      outcome: 'accepted',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(held.leases).toEqual([true, true])
    held.finish('replayed answer\n')
    await vi.advanceTimersByTimeAsync(0)
    expect((await handle.state()).phase).toBe('idle')
    expect(await takeEvents(handle)).toContainEqual(
      expect.objectContaining({ t: 'turn', ev: expect.objectContaining({ ev: 'completed' }) }),
    )
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(held.signals).toEqual([])
    expect(held.startEngine).not.toHaveBeenCalled()
  })

  it.each([
    'invalid digest',
    'different turn',
  ])('keeps the guard after a refused send: %s', async (kind) => {
    const { handle, held, sessionId } = await adopt({ budget: 60_000 })
    const input = makeTurn(sessionId, {
      accountId: 'native:grok:fp-1',
      ...(kind === 'invalid digest' ? { digest: 'bad' } : { turnId: 'another-turn' }),
    })
    expect(await handle.send(input, { origin: 'system', delivery: 'when-ready' })).toMatchObject({
      outcome: 'refused',
    })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(held.signals).toEqual([15])
    expect(held.startEngine).not.toHaveBeenCalled()
  })

  it('cancels the guard when the child exits by itself', async () => {
    const { held } = await adopt({ budget: 60_000 })
    held.finish()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(held.signals).toEqual([])
  })

  it.each(['clear', 'dispose'] as const)('releases the guard during runtime %s', async (kind) => {
    const { held, runtime, sessionId } = await adopt({ budget: 60_000 })
    if (kind === 'clear') runtime.clear(sessionId)
    else runtime.dispose()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(held.signals).toEqual([])
    expect(held.alive()).toBe(true)
  })

  it.each([
    'unreadable marker',
    'another writer',
  ])('does not stop a child it cannot own: %s', async (kind) => {
    const { held } = await adopt({
      budget: 60_000,
      ...(kind === 'unreadable marker' ? { rawMarker: 'interactive output\n' } : { lease: false }),
    })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(held.signals).toEqual([])
    expect(held.alive()).toBe(true)
  })
})

describe('headless history and rebind', () => {
  it('reads transcript history through the host with the learned resume', async () => {
    const { runtime, host, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      host.historyItems.push({ id: 'u-1', role: 'user', text: 'hello' })
      await handle.send(makeTurn(sessionId), { origin: 'system', delivery: 'when-ready' })
      runners.turns[0]?.resolve({ harnessSessionId: 'h-1', output: 'hi' })
      await flush()
      const page = await handle.transcript.history({ limit: 10 })
      expect(page.items.map((item) => item.text)).toEqual(['hello'])
    } finally {
      runtime.dispose()
    }
  })

  it('resumes by rebinding the transcript to the ref', async () => {
    const { runtime, host } = makeRuntime()
    try {
      const spec = makeSpec('claude-code')
      const sessionId = asSessionId('headless-resume-1')
      const handle = await runtime.resumeWithId(
        sessionId,
        { kind: 'claude-session', value: 'h-resumed' },
        spec,
      )
      expect(handle.binding.resume).toMatchObject({ value: 'h-resumed' })
      expect(host.binds).toMatchObject([
        { sessionId, agentKind: 'claude-code', cwd: '/repo', resumeValue: 'h-resumed' },
      ])
    } finally {
      runtime.dispose()
    }
  })

  it('adopts on exact process identity and refuses anything else', async () => {
    const { runtime, host } = makeRuntime()
    try {
      const sessionId = asSessionId('headless-adopt-1')
      const binding = {
        sessionId,
        driver: 'headless' as const,
        family: 'server' as const,
        harness: 'claude-code',
        workdir: '/repo',
        resume: { kind: 'claude-session', value: 'h-adopt' },
        process: { key: `podium-${sessionId}` },
        bindingVersion: 3,
      }
      const handle = await runtime.adopt(binding)
      expect(handle.binding.bindingVersion).toBe(4)
      expect(handle.binding.resume).toMatchObject({ value: 'h-adopt' })
      expect(host.binds).toMatchObject([{ sessionId, resumeValue: 'h-adopt' }])
      const events = await takeEvents(handle)
      expect(events.at(-1)).toMatchObject({
        t: 'process',
        ev: { ev: 'adopted', bindingVersion: 4 },
      })
      await expect(
        runtime.adopt({ ...binding, process: { key: 'podium-someone-else' } }),
      ).rejects.toThrow(/exact process identity mismatch/)
    } finally {
      runtime.dispose()
    }
  })

  it('answers unknown asks as unknown-interaction; attach, draft and usage stay unsupported', async () => {
    const { runtime } = makeRuntime()
    try {
      const { handle } = await createHandle(runtime)
      expect(await handle.answer('ask:1', { decision: 'allow' })).toMatchObject({
        ok: false,
        reason: 'unknown-interaction',
      })
      expect(await handle.interactions()).toEqual([])
      expect(await handle.attach({ mode: 'peek', holder: 'test' })).toMatchObject({
        reason: 'unsupported',
      })
      expect(await handle.usage()).toMatchObject({ reason: 'unsupported' })
    } finally {
      runtime.dispose()
    }
  })

  it('stages through the host while live, and refuses once the session has ended', async () => {
    const { runtime } = makeRuntime()
    try {
      const { handle } = await createHandle(runtime)
      const source = { bytes: new Uint8Array([1]), filename: 'a.zip', mediaType: 'application/zip' }
      expect(await handle.stageAttachment(source)).toMatchObject({
        filename: 'a.zip',
        kind: 'file',
      })
      await handle.kill()
      expect(await handle.stageAttachment(source)).toMatchObject({ reason: 'not_running' })
    } finally {
      runtime.dispose()
    }
  })

  it.each([
    '/tmp/claude-session.jsonl',
    'C:\\tmp\\claude-session.jsonl',
  ])('machine paths: exports the harness-native transcript from %s', async (path) => {
    const { runtime, runners, host } = makeRuntime()
    host.archiveTranscript = async () => ({ path })
    try {
      const { handle, sessionId } = await createHandle(runtime)
      // No conversation yet: the harness has minted nothing to archive.
      await expect(handle.export()).rejects.toMatchObject({ refusal: { reason: 'no_resume_ref' } })
      await handle.send(makeTurn(sessionId), { origin: 'system', delivery: 'when-ready' })
      runners.turns[0]?.resolve({ harnessSessionId: 'h-export-1', output: 'done' })
      await flush()
      const archive = await handle.export()
      expect(archive).toMatchObject({
        harness: 'claude-code',
        formatVersion: 1,
        resume: { value: 'h-export-1' },
      })
      expect(archive.files).toHaveLength(1)
      expect(archive.files[0]?.path).toBe('claude-session.jsonl')
      expect(archive.binding).toMatchObject({
        sessionId,
        driver: 'headless',
        family: 'server',
        harness: 'claude-code',
      })
    } finally {
      runtime.dispose()
    }
  })

  it('refuses export where the harness declares no handoff transcript', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime, 'grok')
      await handle.send(makeTurn(sessionId, { accountId: 'native:grok:fp-1' }), {
        origin: 'system',
        delivery: 'when-ready',
      })
      runners.turns[0]?.resolve({ harnessSessionId: 'grok-1', output: 'done' })
      await flush()
      await expect(handle.export()).rejects.toMatchObject({
        refusal: { reason: 'unsupported' },
      })
    } finally {
      runtime.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Structured permissions (claude-sdk turns)
// ---------------------------------------------------------------------------

describe('headless structured permissions', () => {
  it('opens a permission ask around the SDK callback and answers it into the child', async () => {
    const { runtime, host, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(
        makeTurn(sessionId, { turnId: 'perm-1', posture: { mode: 'supervised' } }),
        {
          origin: 'system',
          delivery: 'when-ready',
        },
      )
      const turn = runners.turns[0]
      expect(turn?.spec).toMatchObject({ structuredPermissions: true })
      expect(typeof turn?.onPermission).toBe('function')
      turn?.onPermission?.({ id: 'perm-ask-1', toolName: 'Bash', input: { command: 'rm -rf /' } })
      await flush()
      const open = await handle.interactions()
      expect(open).toHaveLength(1)
      expect(open[0]).toMatchObject({
        id: 'perm-ask-1',
        kind: 'permission',
        source: 'sdk-callback',
        answerable: 'structured',
      })
      expect((await handle.state()).phase).toBe('needs_user')
      expect(await handle.snapshot().then((snap) => snap.interactions)).toHaveLength(1)
      // The ask reaches the server aggregate through its own frame, not just
      // the coarse event stream.
      expect(
        host.sent.some(
          (msg) => msg.type === 'runtimeInteractionAsked' && msg.interaction.id === 'perm-ask-1',
        ),
      ).toBe(true)
      // A second send while blocked refuses needs_user rather than piling on.
      expect(
        await handle.send(makeTurn(sessionId, { turnId: 'perm-2' }), {
          origin: 'system',
          delivery: 'when-ready',
        }),
      ).toMatchObject({ outcome: 'refused', refusal: { reason: 'needs_user' } })
      const outcome = await handle.answer('perm-ask-1', {
        kind: 'permission',
        decision: 'deny',
        feedback: 'not today',
      })
      expect(outcome).toEqual({ ok: true })
      expect(turn?.answered).toEqual([
        { interactionId: 'perm-ask-1', answer: { decision: 'deny', feedback: 'not today' } },
      ])
      expect(await handle.interactions()).toEqual([])
      expect(
        await handle.answer('perm-ask-1', { kind: 'permission', decision: 'deny' }),
      ).toMatchObject({ ok: false, reason: 'already-answered' })
      turn?.resolve({ harnessSessionId: 'h-perm-1', output: 'done' })
      await flush()
      expect((await handle.state()).phase).toBe('idle')
    } finally {
      runtime.dispose()
    }
  })

  it('refuses allow-always the provider never offered and expires asks with the turn', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(
        makeTurn(sessionId, { turnId: 'perm-2', posture: { mode: 'supervised' } }),
        {
          origin: 'system',
          delivery: 'when-ready',
        },
      )
      const turn = runners.turns[0]
      turn?.onPermission?.({ id: 'perm-ask-2', toolName: 'Edit' })
      await flush()
      expect(
        await handle.answer('perm-ask-2', { kind: 'permission', decision: 'allow-always' }),
      ).toMatchObject({ ok: false, reason: 'not-yet-supported' })
      expect(await handle.interactions()).toHaveLength(1)
      // The turn dies with the ask still open: the ask expires rather than
      // parking the session on a callback that no longer exists.
      runners.turns[0]?.reject(new Error('turn interrupted'))
      await flush()
      expect(await handle.interactions()).toEqual([])
      const events = await takeEvents(handle)
      expect(events.some((event) => event.t === 'interaction' && event.ev.ev === 'expired')).toBe(
        true,
      )
    } finally {
      runtime.dispose()
    }
  })

  it('drops replayed permission asks already open or already answered', async () => {
    const { runtime, host, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(
        makeTurn(sessionId, { turnId: 'perm-dedupe', posture: { mode: 'supervised' } }),
        { origin: 'system', delivery: 'when-ready' },
      )
      const turn = runners.turns[0]
      turn?.onPermission?.({ id: 'perm-dedupe-1', toolName: 'Bash', input: { command: 'ls' } })
      await flush()
      expect(await handle.interactions()).toHaveLength(1)
      const askedCount = () =>
        host.sent.filter(
          (msg) => msg.type === 'runtimeInteractionAsked' && msg.interaction.id === 'perm-dedupe-1',
        ).length
      expect(askedCount()).toBe(1)

      // Runtime events replay on reconnect: the same ask id delivered again
      // while open must not re-register or re-emit (different payload proves
      // the second delivery is dropped rather than overwriting).
      turn?.onPermission?.({ id: 'perm-dedupe-1', toolName: 'Edit', input: { command: 'other' } })
      await flush()
      expect(await handle.interactions()).toHaveLength(1)
      expect(askedCount()).toBe(1)
      expect((await handle.interactions())[0]).toMatchObject({
        id: 'perm-dedupe-1',
        kind: 'permission',
        payload: expect.objectContaining({ toolName: 'Bash' }),
      })

      // After the answer moves the id to `answered`, a replayed ask for the
      // same id must also drop: the user already answered.
      expect(
        await handle.answer('perm-dedupe-1', { kind: 'permission', decision: 'deny' }),
      ).toEqual({ ok: true })
      expect(await handle.interactions()).toHaveLength(0)
      turn?.onPermission?.({ id: 'perm-dedupe-1', toolName: 'Bash', input: { command: 'ls' } })
      await flush()
      expect(await handle.interactions()).toHaveLength(0)
      expect(askedCount()).toBe(1)
      expect(
        await handle.answer('perm-dedupe-1', { kind: 'permission', decision: 'deny' }),
      ).toMatchObject({ ok: false, reason: 'already-answered' })
    } finally {
      runtime.dispose()
    }
  })

  it('accepts the UI allow shorthand and allow-always with suggestions', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const { handle, sessionId } = await createHandle(runtime)
      await handle.send(
        makeTurn(sessionId, { turnId: 'perm-3', posture: { mode: 'supervised' } }),
        {
          origin: 'system',
          delivery: 'when-ready',
        },
      )
      const turn = runners.turns[0]
      turn?.onPermission?.({
        id: 'perm-ask-3',
        toolName: 'Write',
        suggestions: [{ type: 'allow' }],
      })
      await flush()
      // `allow` is the UI shorthand for a one-shot grant.
      expect(await handle.answer('perm-ask-3', { decision: 'allow' })).toEqual({ ok: true })
      expect(turn?.answered[0]?.answer.decision).toBe('allow-once')
    } finally {
      runtime.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Procedures override
// ---------------------------------------------------------------------------

describe('headless procedures', () => {
  it('carries TurnInput.id into the hosted procedure as the turn identity', async () => {
    const { runtime, runners } = makeRuntime()
    try {
      const driver = runtime.driverFor('claude-code')
      const handle = await driver.create(makeSpec('claude-code'))
      const sessionId = handle.binding.sessionId
      const procedures = resolveProcedures(driver)
      const waited = procedures.askAndAwait(handle, makeTurn(sessionId, { turnId: 'proc-turn' }), {
        origin: 'system',
      })
      await flush()
      expect(runners.turns).toHaveLength(1)
      runners.turns[0]?.emit({ kind: 'status', status: 'running', harnessSessionId: 'h-p' })
      runners.turns[0]?.resolve({ harnessSessionId: 'h-p', output: 'procedural' })
      const terminal = await waited
      expect(terminal).toMatchObject({ ev: 'completed', turnEpoch: 1, verdict: 'done' })
      await expect(
        procedures.askAndAwait(handle, { text: 'no identity' }, { origin: 'system' }),
      ).rejects.toThrow(/TurnInput.id/)
    } finally {
      runtime.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// The tool-less account fence (moved from apps/daemon/src/control/headless.test.ts)
// ---------------------------------------------------------------------------

describe('tool-less headless account fence', () => {
  const inventory = (fingerprint: string) => ({
    agents: [
      {
        kind: 'claude-code' as const,
        installed: true,
        version: 'test',
        login: {
          state: 'in' as const,
          identity: { fingerprint, email: 'operator@example.test' },
        },
      },
    ],
  })

  it('refuses an ambient HOME or a login fingerprint swap immediately before launch', () => {
    const accountId = asAccountId('native:claude-code:first')
    expect(() =>
      assertNativeHeadlessAccount({
        agent: 'claude-code',
        accountId,
        accountHome: undefined,
        inventory: inventory('first'),
      }),
    ).toThrow(/separately provisioned account HOME/)
    expect(() =>
      assertNativeHeadlessAccount({
        agent: 'claude-code',
        accountId,
        accountHome: { path: '/isolated/account' },
        inventory: inventory('second'),
      }),
    ).toThrow(/fingerprint changed before launch/)
    expect(() =>
      assertNativeHeadlessAccount({
        agent: 'claude-code',
        accountId,
        accountHome: { path: '/isolated/account' },
        inventory: inventory('first'),
      }),
    ).not.toThrow()
  })
})
