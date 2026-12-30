import {
  asAgentIdentityId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type SessionId,
  savedOfAgentState,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionPresentRow } from '../../store/saved-readings'
import { readingsOf } from '../live-readings/session-now'
import { SessionClientControl, type SessionClientControlPorts } from './client-control'
import { type MachineReconcilerPorts, SessionMachineReconciler } from './machine-reconciler'
import { Session } from './session'
import { SessionClientPlane, type SessionClientPlanePorts } from './session-client-plane'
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

function fixture() {
  const session = new Session({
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
  const savedReadings = {
    async sessionsPresent(ids: readonly SessionId[]): Promise<SessionPresentRow[]> {
      expect(ids).toEqual([session.sessionId])
      return [
        {
          sessionId: session.sessionId,
          ownerUserId: session.ownerUserId,
          status: session.status,
          machineId: session.machineId,
          createdAt: session.createdAt,
          activityAt: null,
          contextUse: undefined,
          linkHolder: undefined,
          saved: {
            machineId: session.machineId,
            value: savedOfAgentState(
              { state: 'idle', since: session.createdAt, workingMsTotal: 7_000 },
              session.createdAt,
            ),
          },
        },
      ]
    },
  }
  const store = { savedReadings } as unknown as SessionTeardownPorts['store']
  return { session, events, entered, commit, repository, store }
}

describe('durable session write ordering', () => {
  it('hibernate stores its park command in the parking write, before a successful return', async () => {
    const f = fixture()
    const teardown = new SessionTeardown({
      sessions: new Map([[f.session.sessionId, f.session]]),
      repository: f.repository,
      store: f.store,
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
})

describe('async session port boundaries', () => {
  it('reattach includes the committed fence identity and resolved transcript hint', async () => {
    const f = fixture()
    f.session.requestedDriverId = 'headless'
    f.session.requestedModel = 'selected-model'
    f.session.requestedEffort = 'low'
    const plane = new SessionClientPlane({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      savedReadings: readingsOf(f.store),
      observerIdentity: {
        fence: async () => {
          await Promise.resolve()
          return { observationGeneration: 7, bindingVersion: 4, providerSessionId: 'provider' }
        },
      },
      memory: {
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
      workingMsTotal: 7_000,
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
})
