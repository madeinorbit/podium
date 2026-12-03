import {
  asAgentIdentityId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type MachineId,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { SessionClientControl, type SessionClientControlPorts } from './client-control'
import type { HandoffPlacement } from './handoff/placement'
import type { HandoffPorts } from './handoff/ports'
import type { HandoffPreflightResult } from './handoff/preflight'
import { HandoffTransfer, type HandoffTransferPorts } from './handoff/transfer'
import { type MachineReconcilerPorts, SessionMachineReconciler } from './machine-reconciler'
import type { SessionRepository } from './repository'
import { Session } from './session'
import { SessionClientPlane, type SessionClientPlanePorts } from './session-client-plane'
import { SessionRevival, type SessionRevivalPorts } from './session-revival'
import { type SessionStatePorts, SessionStateService } from './session-state/service'
import { SessionTeardown, type SessionTeardownPorts } from './session-teardown'

/**
 * The park command (POD-7756) as an event in the fixture's list: where it is stored relative to
 * the commit is what these tests pin. The cancel a wake makes is left out of the list.
 */
const parks = vi.hoisted(() => ({ events: [] as string[] }))
vi.mock('./park-command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./park-command')>()),
  orderPark: async () => {
    parks.events.push('park')
  },
  cancelOpenParks: async () => {},
}))

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture(headless = false) {
  const session = new Session({
    headless,
    ownerUserId: firstAdminMemberId(),
    delegation: {
      actor: asAgentIdentityId('durable-order'),
      onBehalfOf: firstAdminMemberId(),
      grantedScope: { kind: 'all' },
      parentBindingId: null,
      revision: 1,
    },
    sessionId: asSessionId('durable-order'),
    durableLabel: 'podium-durable-order',
    agentKind: 'claude-code',
    cwd: '/source',
    title: 'Durable ordering',
    origin: { kind: 'spawn' },
    createdAt: '2026-09-08T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    machineId: asMachineId('machine'),
    toDaemon: () => {},
  })
  session.status = 'live'
  session.resume = { kind: 'claude-session', value: 'conversation' }
  const events: string[] = []
  parks.events = events
  const entered = deferred()
  const commit = deferred()
  // Serves both shapes: the repository's `write(writer, session, mutate)` and
  // the PORT a session service takes, `write(session, mutate)`, which is the
  // repository's write with its writer bound.
  const repository = {
    async write(...args: unknown[]) {
      const [subject, mutate, additional] = (args[0] instanceof Session ? args : args.slice(1)) as [
        Session,
        (draft: ReturnType<Session['captureDurableState']>) => unknown,
        ((scope: unknown) => unknown) | undefined,
      ]
      const draft = subject.captureDurableState()
      mutate(draft)
      entered.resolve()
      await commit.promise
      // The write's own additional statements run inside it, before the commit.
      await additional?.(undefined)
      subject.restoreDurableState(draft)
      events.push('commit')
    },
  }
  return { session, events, entered, commit, repository }
}

describe('durable session write ordering', () => {
  it('requires a promise from the handoff durable write port', () => {
    type RequiresPromise<T extends Promise<void>> = T
    const committed: RequiresPromise<ReturnType<HandoffPorts['write']>> = Promise.resolve()
    expect(committed).toBeInstanceOf(Promise)
  })
  it('hibernate stores its park command in the parking write, before a successful return', async () => {
    const f = fixture()
    const teardown = new SessionTeardown({
      sessions: new Map([[f.session.sessionId, f.session]]),
      repository: f.repository,
      now: () => 0,
      autoContinue: { onSessionGone() {} },
      broadcastSessions() {},
    } as unknown as SessionTeardownPorts)
    const pending = teardown.hibernateSession({ sessionId: f.session.sessionId }).then((result) => {
      f.events.push(`return:${f.session.status}`)
      return result
    })
    await f.entered.promise
    f.commit.resolve()
    expect(await pending).toEqual({ ok: true })
    expect(f.events).toEqual(['park', 'commit', 'return:hibernated'])
  })

  it('handoff rechecks grants after parking and restores an un-killed source on revocation', async () => {
    const f = fixture()
    let revoked = false
    const transfer = new HandoffTransfer({
      write: f.repository.write,
      onSessionGone() {},
      broadcastSessions() {},
      toMachine: () => {
        f.events.push('kill')
      },
    } as unknown as HandoffTransferPorts)
    const pending = transfer.apply(
      { session: f.session } as HandoffPlacement,
      {} as HandoffPreflightResult,
      { sessionId: f.session.sessionId, machineId: asMachineId('target') },
      {} as Parameters<HandoffTransfer['apply']>[3],
      () => {
        if (revoked) throw new Error('machine grant revoked')
      },
    )
    await f.entered.promise
    revoked = true
    f.commit.resolve()
    await expect(pending).rejects.toThrow('machine grant revoked')
    expect(f.session.status).toBe('live')
    expect(f.events).toEqual(['commit', 'commit'])
  })

  it.each([
    'source',
    'rollback',
  ] as const)('handoff %s commit precedes process control', async (phase) => {
    const f = fixture()
    if (phase === 'rollback') f.session.status = 'hibernated'
    const transfer = new HandoffTransfer({
      write: f.repository.write,
      onSessionGone() {},
      broadcastSessions() {},
      toMachine: () => {
        f.events.push('kill')
      },
      sleep: async () => {},
      rpc: {
        runtimeLifecycle: async () => {
          f.events.push('kill')
          return { result: { ok: true, retirement: 'confirmed' } }
        },
        handoffExport: async () => ({ ok: false, error: 'export refused' }),
        handoffBindingFinalize: async () => ({ ok: true }),
      },
      resurrectSession: async () => {
        f.events.push(`resume:${f.session.status}`)
        return { ok: true }
      },
    } as unknown as HandoffTransferPorts)
    const pending = transfer
      .apply(
        { session: f.session, sourceRepo: { repoId: 'repo' } } as HandoffPlacement,
        {} as HandoffPreflightResult,
        { sessionId: f.session.sessionId, machineId: asMachineId('target') },
        {} as Parameters<HandoffTransfer['apply']>[3],
        () => {},
      )
      .then(
        () => 'unexpected success',
        (error) => error.message,
      )
    await f.entered.promise
    f.commit.resolve()
    expect(await pending).toBe('export refused')
    expect(f.events).toEqual(
      phase === 'source'
        ? ['commit', 'kill', 'commit', 'resume:hibernated']
        : ['commit', 'resume:hibernated'],
    )
  })

  it('handoff aborts before export when source retirement is unconfirmed', async () => {
    const f = fixture()
    const transfer = new HandoffTransfer({
      write: f.repository.write,
      onSessionGone() {},
      broadcastSessions() {},
      toMachine: () => {
        f.events.push('escalation-kill')
      },
      sleep: async () => {},
      rpc: {
        // A legacy acknowledgement: the verb ran, but no process death was measured.
        runtimeLifecycle: async () => {
          f.events.push('lifecycle')
          return { result: { ok: true } }
        },
        handoffExport: async () => {
          f.events.push('export')
          return { ok: false, error: 'export must not run' }
        },
        handoffBindingFinalize: async () => ({ ok: true }),
      },
      resurrectSession: async () => ({ ok: true }),
    } as unknown as HandoffTransferPorts)
    const pending = transfer
      .apply(
        { session: f.session, sourceRepo: { repoId: 'repo' } } as HandoffPlacement,
        {} as HandoffPreflightResult,
        { sessionId: f.session.sessionId, machineId: asMachineId('target') },
        {} as Parameters<HandoffTransfer['apply']>[3],
        () => {},
      )
      .then(
        () => 'unexpected success',
        (error) => error.message,
      )
    await f.entered.promise
    f.commit.resolve()
    expect(await pending).toBe('source process retirement was not confirmed')
    expect(f.events).toEqual(['commit', 'lifecycle', 'escalation-kill', 'commit'])
  })

  function revival(f: ReturnType<typeof fixture>) {
    return new SessionRevival({
      repository: f.repository,
      instructionsForStart: async () => ({ instructions: [], commit: async () => {} }),
      observerIdentity: {
        fence: async () => {
          f.events.push(`fence:${f.session.status}`)
        },
      },
      toMachine: (_machine: MachineId, message: ControlMessage) => {
        if (message.type === 'spawn') f.events.push(`spawn:${message.cwd}`)
      },
      launchConfig: {
        modelDefaults: async () => ({}),
        storedCredential: async () => ({ ok: true, credentialId: null }),
        access: async () => ({ ok: true, credentialId: null }),
      },
      state: { draftSyncEnabled: () => false },
      // The owner is read again right before the row becomes starting (POD-7594).
      store: { users: { get: async (id: string) => ({ id }) } },
      broadcastSessions() {},
    } as unknown as SessionRevivalPorts)
  }

  it('revival commits starting state and cwd before fence and spawn', async () => {
    const f = fixture()
    f.session.status = 'hibernated'
    const pending = revival(f).finishResurrect(f.session, { ok: true, cwd: '/target' })
    await f.entered.promise
    f.commit.resolve()
    expect(await pending).toEqual({ ok: true })
    expect(f.events).toEqual(['commit', 'fence:starting', 'spawn:/target'])
  })

  it('revival refuses a session archived while its commit was pending', async () => {
    const f = fixture()
    f.session.status = 'hibernated'
    // Retirement is visible when the write completes, before the continuation.
    const write = f.repository.write
    f.repository.write = async (...args) => {
      await write(...args)
      f.session.archived = true
    }
    const pending = revival(f).finishResurrect(f.session, { ok: true, cwd: '/target' })
    await f.entered.promise
    f.commit.resolve()
    expect(await pending).toEqual({ ok: false, reason: 'session is archived' })
    expect(f.events).toEqual(['commit'])
  })
})

describe('async session port boundaries', () => {
  it('reattach includes the committed fence identity and resolved transcript hint', async () => {
    const f = fixture(true)
    f.session.requestedModel = 'selected-model'
    f.session.requestedEffort = 'low'
    const plane = new SessionClientPlane({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      observerIdentity: {
        fence: async () => {
          await Promise.resolve()
          return { observationGeneration: 7, bindingVersion: 4, providerSessionId: 'provider' }
        },
      },
      rpc: {
        transcriptPathHint: async () => {
          await Promise.resolve()
          return { pathHint: '/recorded/transcript' }
        },
      },
      machines: { ownershipRows: async () => [], grantsForMachine: async () => [] },
      state: { draftSyncEnabled: () => false },
    } as unknown as SessionClientPlanePorts)
    expect(await plane.reattachMessageFor(f.session, f.session.machineId)).toMatchObject({
      type: 'reattach',
      model: 'selected-model',
      effort: 'low',
      observationGeneration: 7,
      observationBindingVersion: 4,
      observationProviderSessionId: 'provider',
      pathHint: '/recorded/transcript',
      binding: { transitionId: `reattach:${f.session.sessionId}:7` },
    })
  })

  it('census repair commits live (awaiting its rebind) before preparing its reattach', async () => {
    const f = fixture()
    f.session.status = 'hibernated'
    const reconciler = new SessionMachineReconciler({
      sessions: () => [f.session],
      write: f.repository.write,
      markVolatileSessionDirty() {},
      reattachMessage: async () => {
        f.events.push(`reattach:${f.session.status}`)
        return { type: 'reattach' } as ControlMessage
      },
      toMachine: () => {
        f.events.push('send')
      },
      broadcastSessions() {},
    } as unknown as MachineReconcilerPorts)
    const pending = reconciler.reviveParkedButAlive(f.session, f.session.machineId, 'test census', {
      measuredPtyHost: true,
    })
    await f.entered.promise
    f.commit.resolve()
    await pending
    expect(f.events).toEqual(['commit', 'reattach:live', 'send'])
  })

  it.each([
    'setSessionDraft',
    'draftEdit',
  ] as const)('%s frame waits for its draft port', async (type) => {
    const entered = deferred(),
      release = deferred()
    const events: string[] = []
    const write = async () => {
      entered.resolve()
      await release.promise
      events.push('draft saved')
    }
    const control = new SessionClientControl({
      setDraft: write,
      editDraft: write,
      // A draft frame is its session's readers' only (POD-7561).
      sessionOwner: async () => ({ owner: firstAdminMemberId() }),
    } as unknown as SessionClientControlPorts)
    const pending = control
      .onFrame(
        { user: firstAdminMemberId() } as Parameters<SessionClientControl['onFrame']>[0],
        { id: 'client' } as Parameters<SessionClientControl['onFrame']>[1],
        { type, sessionId: asSessionId('draft'), text: '', baseRev: 0 },
      )
      .then(() => {
        events.push('frame returned')
      })
    await entered.promise
    release.resolve()
    await pending
    expect(events).toEqual(['draft saved', 'frame returned'])
  })

  it.each([
    'archive',
    'shell',
  ] as const)('%s parking stores its park command in the parking write', async (kind) => {
    const f = fixture()
    if (kind === 'shell') Object.assign(f.session, { agentKind: 'shell' })
    const teardown = new SessionTeardown({
      sessions: new Map([[f.session.sessionId, f.session]]),
      repository: f.repository,
      now: () => 0,
      autoContinue: { onSessionGone() {} },
      rearmUnread: async () => {},
      broadcastSessions() {},
    } as unknown as SessionTeardownPorts)
    const pending =
      kind === 'archive'
        ? teardown.parkArchivedSession(undefined as never, f.session.sessionId)
        : teardown.parkShellSession(f.session.sessionId)
    await f.entered.promise
    f.commit.resolve()
    await pending
    expect(f.events).toEqual(['park', 'commit'])
    expect(f.session.status).toBe('hibernated')
  })

  it('a draft revision is published only after its DRAFT-tag commit', async () => {
    const f = fixture()
    const state = new SessionStateService({
      store: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        sessions: { setDraftDoc: async () => {}, draftDocOf: async () => undefined },
      },
      getSession: () => f.session,
      // The draft's audience is its session's readers (POD-7561).
      sessionOwner: async () => ({ owner: firstAdminMemberId() }),
      writeSession: async (
        _writer: Parameters<SessionStatePorts['writeSession']>[0],
        _id: Parameters<SessionStatePorts['writeSession']>[1],
        mutate: Parameters<SessionStatePorts['writeSession']>[2],
      ) => {
        await f.repository.write(f.session, mutate)
      },
      broadcastToClients: () => {
        f.events.push('published')
      },
      broadcastSessions() {},
    } as unknown as SessionStatePorts)
    const pending = state.setDraft({ sessionId: f.session.sessionId, text: 'draft' })
    try {
      await f.entered.promise
      f.commit.resolve()
      await pending
      expect(f.events).toEqual(['commit', 'published'])
    } finally {
      f.commit.resolve()
      await pending
      state.removeSession(f.session.sessionId)
    }
  })

  it('a draft clear cannot overtake an older pending DRAFT-tag commit', async () => {
    const f = fixture()
    const persisted: string[] = []
    const state = new SessionStateService({
      store: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        sessions: {
          setDraftDoc: async (_id: string, doc: { text: string }) => {
            persisted.push(doc.text)
          },
          draftDocOf: async () => undefined,
        },
      },
      // The draft row is written as a change-log commit (POD-6920); this fake
      // runs the write and appends nothing.
      liveWriter: {
        commit: async ({ write }: { write: () => Promise<unknown> }) => ({
          result: await write(),
          changes: [],
        }),
      },
      getSession: () => f.session,
      // The draft's audience is its session's readers (POD-7561).
      sessionOwner: async () => ({ owner: firstAdminMemberId() }),
      writeSession: async (
        _writer: Parameters<SessionStatePorts['writeSession']>[0],
        _id: Parameters<SessionStatePorts['writeSession']>[1],
        mutate: Parameters<SessionStatePorts['writeSession']>[2],
      ) => {
        await f.repository.write(f.session, mutate)
      },
      broadcastToClients() {},
      broadcastSessions() {},
    } as unknown as SessionStatePorts)
    try {
      const older = state.setDraft({ sessionId: f.session.sessionId, text: 'older' })
      await f.entered.promise
      const clear = state.setDraft({ sessionId: f.session.sessionId, text: '' })
      f.commit.resolve()
      await Promise.all([older, clear])
      expect(await state.draftText(f.session.sessionId)).toBe('')
      expect(f.session.draftUpdatedAt).toBeUndefined()
      expect(persisted.at(-1)).toBe('')
    } finally {
      state.removeSession(f.session.sessionId)
    }
  })
})
