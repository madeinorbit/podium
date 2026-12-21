/**
 * THE HIBERNATION SETTINGS THROUGH THE REAL RELAY (POD-7681; design D1, D2). A fake daemon that
 * accepted `machine.settings.v1` records every `machineSettingSet` and `machineSettingDrop`; each
 * case changes one thing the way people and agents change it and reads what reached the machine.
 * Runs on the lane's engine (SQLite by default, Postgres in `server-store-pg`).
 */
import { asMutationId, asUserId, firstAdminMemberId, type SessionId } from '@podium/model'
import { CAP_REPO_ROOT_CHECK, CAP_SESSION_ACCESS, CAP_TOPICS_V1, topicKey } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  HIBERNATION_SESSION_SETTING_KEY,
  HIBERNATION_SETTING_KEY,
  MACHINE_SETTINGS_CAPABILITY,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { localRefreshOf } from '../local-refresh'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { attachTestClient } from '../../test-support/client-transport'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { sessionColumns } from '../../test-support/session-columns'
import type { WriteContexts } from '../../write-contexts'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

const CAPS = [
  CAP_SESSION_ACCESS,
  CAP_REPO_ROOT_CHECK,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
  MACHINE_SETTINGS_CAPABILITY,
]

type SettingFrame = Extract<ControlMessage, { type: 'machineSettingSet' | 'machineSettingDrop' }>

async function world(extraCaps: readonly string[] = []) {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  // The parking-facts listener joins the workspace's local refresh on creation;
  // wait for its starting position so later attachment writes are all told.
  await localRefreshOf(store).positioned()
  const machine = store.hostMachine!.id
  const frames: ControlMessage[] = []
  const connect = async (held: unknown[] = []) => {
    await attachHostDaemon(reg, (message) => frames.push(message), {
      caps: [...CAPS, ...extraCaps],
      repos: ['/r'],
    })
    // A daemon that connects reports what it holds; the server sends what is newer.
    await reg.gateway.routeDaemonFrame(machine, {
      type: 'machineSettingsHeld',
      complete: true,
      settings: held,
    } as never)
  }
  await connect()
  const settingFrames = (key: string, scopeId?: string): SettingFrame[] =>
    frames.filter(
      (m): m is SettingFrame =>
        (m.type === 'machineSettingSet' || m.type === 'machineSettingDrop') &&
        m.key === key &&
        (scopeId === undefined || m.scopeId === scopeId),
    )
  /** The parking facts the daemon holds for a session now: the last set, or undefined after a drop. */
  const factsOf = (sessionId: SessionId) => {
    const last = settingFrames(HIBERNATION_SESSION_SETTING_KEY, sessionId).at(-1)
    return last?.type === 'machineSettingSet' ? (last.value as Record<string, unknown>) : undefined
  }
  const bound = async (
    input: { agentKind?: 'claude-code' | 'shell'; issueId?: string; spawnedBy?: string } = {},
  ) => {
    const agentKind = input.agentKind ?? 'claude-code'
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind,
      cwd: '/r',
      ...(input.issueId ? { issueId: input.issueId as never } : {}),
      ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
    })
    await reg.gateway.routeDaemonFrame(machine, {
      type: 'bind',
      sessionId,
      cwd: '/r',
      cmd: agentKind === 'shell' ? 'bash' : 'claude',
      agentKind,
      geometry: { cols: 100, rows: 30 },
    } as never)
    return sessionId
  }
  const writer = reg.issues.reports.store.serverWriter
  return { store, reg, machine, frames, connect, settingFrames, factsOf, bound, writer }
}

type World = Awaited<ReturnType<typeof world>>

const setPolicy = async (w: World, patch: Record<string, unknown>) => {
  const current = await w.reg.services.settings.getSettings()
  await w.reg.services.settings.setSettingsFor(firstAdminMemberId(), {
    ...current,
    hibernation: { ...current.hibernation, ...patch },
  })
}

describe('the hibernation policy setting', () => {
  it('a change of the policy raises its revision and reaches the connected machine; another setting does not (acceptance 1, 2)', async () => {
    const w = await world()
    const before = await w.store.settings.hibernationRevision()
    await setPolicy(w, { maxIdleSessions: 3 })
    expect(await w.store.settings.hibernationRevision()).toBe(before + 1)
    await vi.waitFor(() =>
      expect(w.settingFrames(HIBERNATION_SETTING_KEY, w.machine).at(-1)).toMatchObject({
        type: 'machineSettingSet',
        revision: before + 1,
        value: expect.objectContaining({ maxIdleSessions: 3 }),
      }),
    )
    const sent = w.settingFrames(HIBERNATION_SETTING_KEY).length
    const current = await w.reg.services.settings.getSettings()
    await w.reg.services.settings.setSettingsFor(firstAdminMemberId(), {
      ...current,
      experimental: { ...current.experimental, workflows: !current.experimental?.workflows },
    } as never)
    expect(await w.store.settings.hibernationRevision()).toBe(before + 1)
    expect(w.settingFrames(HIBERNATION_SETTING_KEY)).toHaveLength(sent)
  })

  it('a machine offline during the change holds the new policy after its next connect (acceptance 3)', async () => {
    const w = await world()
    w.reg.gateway.detachDaemon(w.machine)
    await setPolicy(w, { idleMinutes: 45 })
    const revision = await w.store.settings.hibernationRevision()
    w.frames.length = 0
    await w.connect()
    await vi.waitFor(() =>
      expect(w.settingFrames(HIBERNATION_SETTING_KEY, w.machine).at(-1)).toMatchObject({
        revision,
        value: expect.objectContaining({ idleMinutes: 45 }),
      }),
    )
  })
})

describe('the samples of a machine', () => {
  it('nobody watching: the server asks the machine for no metrics, whatever the policy (acceptance 25)', async () => {
    const w = await world([CAP_TOPICS_V1])
    await setPolicy(w, { enabled: true, maxIdleSessions: 0 })
    await w.bound()
    await vi.waitFor(() =>
      expect(w.settingFrames(HIBERNATION_SETTING_KEY, w.machine).length).toBeGreaterThan(0),
    )
    const key = topicKey('machine.metrics', w.machine)
    expect(w.frames.filter((m) => m.type === 'topicWatch' && m.key === key)).toEqual([])
  })
})

describe('the parking facts of a session', () => {
  it('reach the machine when the session starts', async () => {
    const w = await world()
    const id = await w.bound()
    await vi.waitFor(() =>
      expect(w.factsOf(id)).toEqual({
        issue: 'none',
        heldByDevice: false,
        wakeAt: null,
        childrenRunning: false,
      }),
    )
  })

  it('follow a session attachment through local refresh', async () => {
    const w = await world()
    const issue = await w.reg.issues.crud.create(w.writer, {
      repoPath: '/r',
      title: 'Routing facts',
      startNow: false,
    })
    const id = await w.bound()
    await vi.waitFor(() => expect(w.factsOf(id)?.issue).toBe('none'))
    const sessions = w.reg.live.sessions
    await sessionColumns(w.reg).setSessionIssueId(sessions.serverWriter, id, issue.id)
    await vi.waitFor(() => expect(w.factsOf(id)?.issue).toBe('open'))
    await sessionColumns(w.reg).setSessionIssueId(sessions.serverWriter, id, null)
    await vi.waitFor(() => expect(w.factsOf(id)?.issue).toBe('none'))
  })

  it('follow its issue: closed by another member, reopened, deleted (acceptance 4, 6)', async () => {
    const w = await world()
    const issue = await w.reg.issues.crud.create(w.writer, {
      repoPath: '/r',
      title: 'Facts',
      startNow: false,
    })
    const id = await w.bound({ issueId: issue.id })
    await vi.waitFor(() => expect(w.factsOf(id)?.issue).toBe('open'))
    // Another member's close stops only that member's sessions: this one runs on.
    await w.reg.issues.crud.close(w.writer, issue.id, 'done', { caller: asUserId('u-another') })
    await vi.waitFor(() => expect(w.factsOf(id)?.issue).toBe('closed'))
    await w.reg.issues.crud.update(w.writer, issue.id, { stage: 'backlog' } as never)
    await vi.waitFor(() => expect(w.factsOf(id)?.issue).toBe('open'))
    // Deleting the issue deletes its sessions: their facts are dropped on the machine.
    await w.reg.services.issueSessions.deleteIssue(w.writer, issue.id)
    await vi.waitFor(() =>
      expect(w.settingFrames(HIBERNATION_SESSION_SETTING_KEY, id).at(-1)?.type).toBe(
        'machineSettingDrop',
      ),
    )
    expect(await w.store.parkingFacts.get(id)).toBeUndefined()
  })

  it('are gone once the session ended: its owner closed the issue and the close stopped it (acceptance 6)', async () => {
    const w = await world()
    const issue = await w.reg.issues.crud.create(w.writer, {
      repoPath: '/r',
      title: 'Facts end',
      startNow: false,
    })
    const id = await w.bound({ issueId: issue.id })
    await vi.waitFor(() => expect(w.factsOf(id)?.issue).toBe('open'))
    await w.reg.issues.crud.close(w.writer, issue.id)
    await vi.waitFor(() =>
      expect(w.settingFrames(HIBERNATION_SESSION_SETTING_KEY, id).at(-1)?.type).toBe(
        'machineSettingDrop',
      ),
    )
    expect(await w.store.parkingFacts.get(id)).toBeUndefined()
  })

  it('follow the devices: one takes the session, the last one lets go (acceptance 4)', async () => {
    const w = await world()
    const id = await w.bound()
    await vi.waitFor(() => expect(w.factsOf(id)?.heldByDevice).toBe(false))
    const client = attachTestClient(w.reg.clientGateway, () => {})
    await w.reg.clientGateway.routeClientFrame(client, { type: 'attach', sessionId: id })
    await w.reg.clientGateway.routeClientFrame(client, {
      type: 'viewState',
      visible: [id],
      focused: id,
    })
    await vi.waitFor(() => expect(w.factsOf(id)?.heldByDevice).toBe(true))
    await w.reg.clientGateway.routeClientFrame(client, {
      type: 'viewState',
      visible: [],
      focused: null,
    } as never)
    await w.reg.clientGateway.routeClientFrame(client, { type: 'detach', sessionId: id })
    await vi.waitFor(() => expect(w.factsOf(id)?.heldByDevice).toBe(false))
  })

  it('follow a scheduled wake-up: created, changed, removed (acceptance 4)', async () => {
    const w = await world()
    const id = await w.bound()
    await vi.waitFor(() => expect(w.factsOf(id)).toBeDefined())
    const writes = w.reg as unknown as { writes: WriteContexts }
    let n = 0
    const commandWriter = () => writes.writes.sync(asMutationId(`m-facts-${++n}`))
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')
    const created = await w.reg.services.automations.create(
      commandWriter(),
      {
        name: 'Wake it',
        repoPath: '/r',
        cron: '0 3 * * *',
        agentKind: 'claude-code',
        prompt: 'continue',
        enabled: true,
        targetSessionId: id,
      } as never,
      principal,
    )
    await vi.waitFor(() => expect(w.factsOf(id)?.wakeAt).toEqual(expect.any(String)))
    const first = w.factsOf(id)?.wakeAt
    await w.reg.services.automations.update(
      commandWriter(),
      created.id,
      { cron: '0 5 * * *' } as never,
      principal,
    )
    await vi.waitFor(() => expect(w.factsOf(id)?.wakeAt).not.toBe(first))
    await w.reg.services.automations.remove(commandWriter(), created.id, principal)
    await vi.waitFor(() => expect(w.factsOf(id)?.wakeAt).toBeNull())
  })

  it('follow a session this one started: it starts, it ends (acceptance 4)', async () => {
    const w = await world()
    const parent = await w.bound()
    await vi.waitFor(() => expect(w.factsOf(parent)?.childrenRunning).toBe(false))
    const child = await w.bound({ spawnedBy: `session:${parent}` })
    await vi.waitFor(() => expect(w.factsOf(parent)?.childrenRunning).toBe(true))
    await w.reg.gateway.routeDaemonFrame(w.machine, {
      type: 'agentExit',
      sessionId: child,
      code: 0,
    } as never)
    await vi.waitFor(() => expect(w.factsOf(parent)?.childrenRunning).toBe(false))
    // The child's own facts are dropped once it ended.
    await vi.waitFor(() =>
      expect(w.settingFrames(HIBERNATION_SESSION_SETTING_KEY, child).at(-1)?.type).toBe(
        'machineSettingDrop',
      ),
    )
  })
})
