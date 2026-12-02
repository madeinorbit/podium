import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRuntimeState } from '@podium/model'
import { asMachineId, asSessionId, firstAdminMemberId, type SessionId } from '@podium/model'
import type { AgentObservation, ObservationProvider, ServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { normalizeSettings } from '@podium/runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import type { SessionStore } from './store'
import { attachTestClient } from './test-support/client-transport'
import { daemonObserver } from './test-support/daemon-observer'
import { attachHostDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'

type RestartKind = 'daemon-only' | 'server-only' | 'server-and-daemon'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const at = (minute: number) => `2026-07-19T${String(minute).padStart(2, '0')}:00:00.000Z`

function runtime(
  phase: AgentRuntimeState['phase'],
  minute: number,
  extra: Partial<AgentRuntimeState> = {},
): AgentRuntimeState {
  return {
    phase,
    since: at(minute),
    workingMsTotal: 0,
    nativeSubagentCount: 0,
    ...extra,
  }
}

function observation(input: {
  sessionId: SessionId
  provider: ObservationProvider
  providerSessionId: string
  generation: number
  cursor: number
  epoch: number
  transitionId: string
  provenance: AgentObservation['provenance']
  transitionKind: AgentObservation['transitionKind']
  prior: AgentRuntimeState['phase']
  state: AgentRuntimeState
  providerAt: string
  sourceEventKind: string
}): AgentObservation {
  return {
    podiumSessionId: input.sessionId,
    provider: input.provider,
    providerSessionId: input.providerSessionId,
    bindingVersion: 1,
    providerTurnId: `turn-${input.epoch}`,
    providerPromptId: `prompt-${input.epoch}`,
    observerGeneration: input.generation,
    providerCursor: {
      segmentId: `${input.provider}:${input.providerSessionId}:terminal-fixture`,
      pathHint: `/isolated/${input.providerSessionId}/history.jsonl`,
      device: 'fixture-device',
      inode: 'fixture-inode',
      components: { file: input.cursor },
    },
    providerAt: input.providerAt,
    receivedAt: at(23),
    sourceEventKind: input.sourceEventKind,
    transitionKind: input.transitionKind,
    provenance: input.provenance,
    inputOrigin: 'provider',
    turnEpoch: input.epoch,
    priorPhase: input.prior,
    nextPhase: input.state.phase,
    transitionId: input.transitionId,
    state: input.state,
  }
}

async function durableCounts(
  store: SessionStore,
  childId: string,
  parentId: string,
): Promise<{
  phaseRows: number
  notificationFacts: number
  queuedParentNudges: number
}> {
  return {
    phaseRows: (await store.events.listEventsSince(0, { kinds: ['session.phase'] })).filter(
      (event) => event.subject === childId,
    ).length,
    notificationFacts: (await store.notificationFacts.hasActive(
      `sessionparentnudge:phase-reported:${childId}`,
      parentId,
      at(23),
    ))
      ? 1
      : 0,
    queuedParentNudges: (await store.messages.listQueued()).filter(
      (message) => message.fromKind === 'system' && message.body.includes(childId),
    ).length,
  }
}

describe('isolated restart notification-storm acceptance', () => {
  it.each([
    ['claude-code', 'claude-terminal-fixture'],
    ['codex', 'codex-terminal-fixture'],
    ['grok', 'grok-terminal-fixture'],
  ] as const)(
    '%s frozen history stays effect-free through daemon, server, and combined restarts',
    async (provider, providerSessionId) => {
      const root = mkdtempSync(join(tmpdir(), `podium-restart-storm-${provider}-`))
      roots.push(root)
      const dbPath = join(root, 'state', 'podium.db')
      const ntfy = vi.fn()
      const telegram = vi.fn()
      const telegramRequest = vi.fn()
      const web: ServerMessage[] = []
      // A server restart reopens the same owned host machine; reminting here
      // would model a replacement machine and invalidate every durable binding.
      const hostMachineId = asMachineId(randomUUID())
      let store = await openTestStore(dbPath, hostMachineId)
      let registry = await SessionRegistry.create(
        store,
        { ntfy, telegram },
        { instanceId: 'default' },
      )
      registry.bus.on('notification.telegramRequested', telegramRequest)
      const controls: ControlMessage[] = []
      const bindKnownSessions = async () => {
        for (const session of await store.sessions.loadSessions())
          await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
            type: 'bind',
            sessionId: asSessionId(session.id),
            cmd: 'fixture',
            cwd: session.cwd,
            agentKind: session.agentKind as import('@podium/model').AgentKind,
            geometry: { cols: 80, rows: 24 },
          })
      }
      const attach = async () => {
        await attachHostDaemon(registry, (msg) => {
          controls.push(msg)
        })
        await bindKnownSessions()
        // This fake daemon keeps no record of what it runs: after each connect it answers the
        // server's list request with its sessions' labels as running but not held, and the
        // server orders each one picked up again (POD-7684).
        const request = controls.findLast((m) => m.type === 'machineSessionsHeldRequest')
        if (request?.type !== 'machineSessionsHeldRequest') throw new Error('no held request')
        const rows = await store.sessions.loadSessions()
        await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'machineSessionsHeld',
          requestId: request.requestId,
          sessions: [],
          otherDurableLabels: rows.map((row) => row.durableLabel),
        })
      }
      await attach()
      await registry.modules.settings.setSettingsFor(
        firstAdminMemberId(),
        normalizeSettings({
          notifications: {
            web: true,
            ntfyTopic: 'isolated-restart-storm',
            telegramChatId: 'fixture-chat',
          },
          experimental: { notifications: true },
          autoContinue: { enabled: true, promptDismissed: true },
        }),
      )
      // The bot token is a server-owned secret and the blob write refuses one
      // (POD-420): configuring it is `setSecret`'s job, which is the only path
      // authorized to write credential material.
      await registry.modules.settings.setSecret('notifications.telegramBotToken', 'fixture-token')
      // Outbound routing is usable only after the same owner's chat has passed
      // the binding ceremony; a preference string alone is intentionally inert.
      await store.telegramBindings.upsert({
        chatId: 'fixture-chat',
        userId: firstAdminMemberId(),
        boundAt: at(0),
        boundBy: {
          actor: { kind: 'user', id: firstAdminMemberId() },
          onBehalfOf: firstAdminMemberId(),
        },
      })
      attachTestClient(registry.clientGateway, (message) => web.push(message))
      const parentId = `parent-${provider}`
      const childId = asSessionId(`child-${provider}`)
      await registry.modules.sessions.createSession({
        sessionId: asSessionId(parentId),
        agentKind: 'claude-code',
        cwd: join(root, 'parent'),
      })
      await registry.modules.sessions.createSession({
        sessionId: childId,
        agentKind: provider,
        cwd: join(root, 'child'),
        spawnedBy: `session:${parentId}`,
      })
      await bindKnownSessions()
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'sessionResumeRef',
        sessionId: childId,
        resume: {
          kind:
            provider === 'claude-code'
              ? 'claude-session'
              : provider === 'codex'
                ? 'codex-thread'
                : 'grok-session',
          value: providerSessionId,
        },
        confidence: 'exact',
      })

      const currentGeneration = async (): Promise<number> => {
        const lease = await store.observationCheckpoints.get(childId)
        if (!lease) throw new Error('missing observation lease')
        return lease.observationGeneration
      }
      // The daemon decides each observation against its own stored checkpoint (POD-7682). Its
      // database survives every restart kind below, so the helper's checkpoint does too.
      const observer = daemonObserver(
        (machineId, message) => registry.gateway.routeDaemonFrame(machineId, message),
        registry.sessionStore.hostMachine!.id,
        {
          sessionId: childId,
          provider,
          providerSessionId: null,
          bindingVersion: 1,
          observerGeneration: await currentGeneration(),
        },
      )
      const deliver = (value: AgentObservation) => observer.observe(value)
      const frozen = (generation: number) =>
        observation({
          sessionId: childId,
          provider,
          providerSessionId,
          generation,
          cursor: 100,
          epoch: 1,
          transitionId: `${provider}:frozen-terminal`,
          provenance: 'bootstrap',
          transitionKind: 'snapshot',
          prior: 'errored',
          state: runtime('errored', 1, {
            error: { class: 'server_error', retryable: true },
          }),
          providerAt: at(1),
          sourceEventKind: 'terminal_fixture_fold',
        })

      const originalRecency = (await store.sessions.loadSessions()).find(
        (row) => row.id === childId,
      )?.lastActiveAt
      const bootstrapAcks: Array<{
        kind: 'initial' | RestartKind
        generation: number
        result: Awaited<ReturnType<typeof deliver>>['kind']
      }> = []
      const deliverBootstrap = async (
        kind: 'initial' | RestartKind,
        value: AgentObservation,
      ): Promise<void> => {
        const verdict = await deliver(value)
        bootstrapAcks.push({ kind, generation: value.observerGeneration, result: verdict.kind })
      }
      await deliverBootstrap('initial', frozen(await currentGeneration()))
      const frozenCheckpoint = (await store.observationCheckpoints.get(childId))?.checkpoint
      if (!frozenCheckpoint) throw new Error('missing frozen checkpoint')
      expect(
        (await store.sessions.loadSessions()).find((row) => row.id === childId)?.lastActiveAt,
      ).toBe(originalRecency)
      expect(await store.observationCheckpoints.getTerminalCandidate(childId)).toBeNull()
      // The first report of the frozen errored state is the only one the server ever sees: what
      // it caused is the baseline the restarts below must not add to.
      const baseline = {
        ntfy: ntfy.mock.calls.length,
        telegram: telegramRequest.mock.calls.length,
        attention: web.filter((message) => message.type === 'attentionEvent').length,
      }

      const bootstrapSnapshots: Array<{ kind: RestartKind; generation: number }> = []
      const restart = async (kind: RestartKind): Promise<void> => {
        controls.length = 0
        if (kind === 'daemon-only') {
          // The server survives. Replacing the daemon forces a provider-history
          // fold against the durable checkpoint after the new lease is issued.
          registry.gateway.detachDaemon(registry.sessionStore.hostMachine!.id)
          await attach()
        } else {
          // Both server restart modes reopen the durable store. Their daemon
          // mechanics differ below: a surviving daemon resends its held snapshot;
          // a replaced daemon folds the frozen provider fixture again.
          await registry.dispose()
          await store.close()
          store = await openTestStore(dbPath, hostMachineId)
          registry = await SessionRegistry.create(
            store,
            { ntfy, telegram },
            { instanceId: 'default' },
          )
          registry.bus.on('notification.telegramRequested', telegramRequest)
          attachTestClient(registry.clientGateway, (message) => web.push(message))
          await attach()
        }
        await vi.waitFor(() =>
          expect(
            controls.some(
              (message) => message.type === 'reattach' && message.sessionId === childId,
            ),
          ).toBe(true),
        )
        const generation = await currentGeneration()
        const recovery = controls.find(
          (message) => message.type === 'reattach' && message.sessionId === childId,
        )
        expect(recovery).toMatchObject({
          type: 'reattach',
          sessionId: childId,
          observationGeneration: generation,
          binding: {
            transitionId: `reattach:${childId}:${generation}`,
            machineAccess: 'allowed',
            sessionAccess: 'allowed',
            principal: { kind: 'system' },
          },
        })
        bootstrapSnapshots.push({ kind, generation })
        if ((await store.observationCheckpoints.getTerminalCandidate(childId))?.confirmedAt) {
          await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
            type: 'agentFrameBatch',
            sessionId: childId,
            frames: [
              Buffer.from('reattach shrink repaint').toString('base64'),
              Buffer.from('reattach restore repaint').toString('base64'),
            ],
          })
        }
        // The new observer folds the frozen history again under the new generation; the
        // daemon's own checkpoint refuses it as a duplicate. A daemon whose last state report
        // was not confirmed before the link dropped sends it again: the state it holds, which
        // after the live turn below is no longer the frozen one.
        observer.advance(generation)
        const held = observer.checkpoint()
        if (kind === 'server-only' && held) {
          // The daemon survived: its observer resends the snapshot it holds, exactly.
          await deliverBootstrap(kind, {
            ...frozen(generation),
            providerCursor: held.providerCursor ?? frozen(generation).providerCursor,
            providerAt: held.providerAt,
            providerTurnId: held.providerTurnId,
            providerPromptId: held.providerPromptId,
            turnEpoch: held.turnEpoch,
            priorPhase: held.turnState.phase,
            nextPhase: held.turnState.phase,
            state: held.turnState,
            transitionId: held.lastTransitionId ?? `${provider}:held-snapshot`,
            sourceEventKind: 'daemon_held_snapshot',
          })
        } else {
          await deliverBootstrap(kind, frozen(generation))
        }
        await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
          type: 'sessionAgentState',
          deliveryId: `${provider}:resent-${kind}-${generation}`,
          sessionId: childId,
          state: held?.turnState ?? frozen(generation).state,
        })
      }

      for (const kind of ['daemon-only', 'server-only', 'server-and-daemon'] as const) {
        await restart(kind)
        await restart(kind)
      }
      // Phase rows are appended in a grouped write one macrotask after the
      // state commit (POD-6233); settle it so the steward and the empty-log
      // assertions below see every row the restarts could have produced.
      await store.events.settleGroupedAppends()
      await registry.runStewardTick()

      expect(bootstrapSnapshots).toHaveLength(6)
      expect(new Set(bootstrapSnapshots.map((entry) => entry.generation)).size).toBe(6)
      expect(bootstrapAcks).toHaveLength(7)
      expect(bootstrapAcks[0]?.result).toBe('snapshot_applied')
      expect(bootstrapAcks.slice(1).every((ack) => ack.result === 'rejected')).toBe(true)
      expect(await store.events.listEventsSince(0, { kinds: ['session.phase'] })).toEqual([])
      expect(
        (await store.sessions.loadSessions()).find((row) => row.id === childId)?.lastActiveAt,
      ).toBe(originalRecency)
      expect(
        (await store.sessions.loadSessions()).find((row) => row.id === childId)?.activityCount ?? 0,
      ).toBe(0)
      expect(await store.observationCheckpoints.getTerminalCandidate(childId)).toBeNull()
      expect(await store.sync.listQueuedMessages(childId)).toEqual([])
      expect(ntfy).toHaveBeenCalledTimes(baseline.ntfy)
      expect(telegramRequest).toHaveBeenCalledTimes(baseline.telegram)
      expect(telegram).not.toHaveBeenCalled()
      expect(web.filter((message) => message.type === 'attentionEvent')).toHaveLength(
        baseline.attention,
      )
      expect(await durableCounts(store, childId, parentId)).toEqual({
        phaseRows: 0,
        notificationFacts: 0,
        queuedParentNudges: 0,
      })

      const generation = await currentGeneration()
      const working = observation({
        sessionId: childId,
        provider,
        providerSessionId,
        generation,
        cursor: 200,
        epoch: 2,
        transitionId: `${provider}:live-working`,
        provenance: 'live',
        transitionKind: 'turn_opened',
        prior: 'errored',
        state: runtime('working', 20),
        providerAt: at(20),
        sourceEventKind: 'provider_prompt_confirmed',
      })
      const terminal = observation({
        sessionId: childId,
        provider,
        providerSessionId,
        generation,
        cursor: 300,
        epoch: 2,
        transitionId: `${provider}:live-terminal`,
        provenance: 'live',
        transitionKind: 'turn_terminal',
        prior: 'working',
        state: runtime('errored', 21, {
          error: { class: 'server_error', retryable: false },
        }),
        providerAt: at(21),
        sourceEventKind: 'provider_terminal_confirmed',
      })
      await deliver(working)
      await deliver(terminal)
      await deliver(terminal)
      const terminalLease = await store.observationCheckpoints.get(childId)
      const terminalCursor = terminalLease?.checkpoint?.providerCursor
      if (!terminalLease || !terminalCursor) throw new Error('missing terminal checkpoint')
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'agentObserverLiveConfirmation',
        sessionId: childId,
        provider,
        providerSessionId,
        bindingVersion: terminalLease.bindingVersion,
        observerGeneration: terminalLease.observationGeneration,
        providerCursor: terminalCursor,
        livePollSequence: 1,
        confirmedAt: at(22),
      })
      await store.events.settleGroupedAppends()
      await registry.runStewardTick()
      await registry.runStewardTick()

      const phaseEvents = await store.events.listEventsSince(0, { kinds: ['session.phase'] })
      expect(phaseEvents.map((event) => (event.payload as { phase: string }).phase)).toEqual([
        'working',
        'errored',
      ])
      expect(ntfy).toHaveBeenCalledTimes(baseline.ntfy + 1)
      expect(telegramRequest).toHaveBeenCalledTimes(baseline.telegram + 1)
      expect(telegramRequest).toHaveBeenCalledWith({
        ownerUserId: firstAdminMemberId(),
        sessionId: childId,
        text: expect.any(String),
      })
      // Owner-routed requests are consumed by MessagingService at the server
      // composition root; the legacy ambient pusher must remain unused.
      expect(telegram).not.toHaveBeenCalled()
      expect(web.filter((message) => message.type === 'attentionEvent')).toHaveLength(
        baseline.attention + 1,
      )
      expect(
        await store.notificationFacts.hasActive(
          `sessionparentnudge:phase-reported:${childId}`,
          parentId,
          at(23),
        ),
      ).toBe(true)
      const candidate = await store.observationCheckpoints.getTerminalCandidate(childId)
      expect(candidate?.confirmedAt).toBe(at(22))
      expect(await durableCounts(store, childId, parentId)).toMatchObject({
        phaseRows: 2,
        notificationFacts: 1,
      })
      expect(
        (await durableCounts(store, childId, parentId)).queuedParentNudges,
      ).toBeLessThanOrEqual(1)

      const effectsBeforeFinalRestart = {
        ntfy: ntfy.mock.calls.length,
        telegram: telegram.mock.calls.length,
        web: web.filter((message) => message.type === 'attentionEvent').length,
        facts: await durableCounts(store, childId, parentId),
      }
      const checkpoint = (await store.observationCheckpoints.get(childId))?.checkpoint
      if (!checkpoint) throw new Error('missing live checkpoint')
      await restart('server-only')
      expect(bootstrapAcks).toHaveLength(8)
      expect(new Set(bootstrapAcks.map((ack) => ack.generation)).size).toBe(8)
      expect(bootstrapAcks.at(-1)?.result).toBe('rejected')
      await store.events.settleGroupedAppends()
      await registry.runStewardTick()
      expect(ntfy).toHaveBeenCalledTimes(effectsBeforeFinalRestart.ntfy)
      expect(telegram).toHaveBeenCalledTimes(effectsBeforeFinalRestart.telegram)
      expect(web.filter((message) => message.type === 'attentionEvent')).toHaveLength(
        effectsBeforeFinalRestart.web,
      )
      expect(await durableCounts(store, childId, parentId)).toEqual(effectsBeforeFinalRestart.facts)
      expect(await store.observationCheckpoints.getTerminalCandidate(childId)).toMatchObject({
        confirmedAt: at(22),
        facts: {
          observerGeneration: await currentGeneration(),
          outputCount: (candidate?.facts.outputCount ?? 0) + 2,
        },
      })
      expect(await registry.modules.sessions.hasValidTerminalProof(childId)).toBe(true)
      expect((await store.observationCheckpoints.get(childId))?.checkpoint).toEqual(checkpoint)

      await registry.dispose()
      await store.close()
    },
    30_000,
  )
})
