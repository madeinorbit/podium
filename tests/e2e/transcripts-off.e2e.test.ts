/**
 * TRANSCRIPTS KEPT OFF THE SERVER, WITH A REAL SERVER AND A REAL DAEMON PROCESS (POD-9520).
 *
 * The machine holds two chats from before the item store, as Claude Code wrote them. With the
 * switch off neither is copied, yet each opens page by page from the machine. Turned on, the chats
 * go up under the numbers the reader already saw. Turned off again with the machine gone, a chat
 * that was never copied says that its machine is offline.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asSessionId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { wireSchemaDigest } from '@podium/protocol'
import { TRANSCRIPT_COPIES_SETTING_KEY } from '@podium/protocol/daemon'
import { ensureInstanceStateIdentity } from '@podium/runtime/instance'
import {
  createMachineSupervisorConnection,
  loadSupervisorState,
  type MachineSupervisorConnection,
  saveSupervisorState,
} from '@podium/runtime/machine-supervisor'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { loadIdentity } from '../../apps/daemon/src/identity'
import { CHAT_COPY_RUNTIME_ITEMS } from '../../apps/server/src/modules/sessions/chat-copy'
import { seedSessionRow } from '../../apps/server/src/test-support/session-row-seed'
import { storeSql } from '../../apps/server/src/test-support/store-sql'
import {
  startTwoMemberInstance,
  type TwoMemberInstance,
} from '../../apps/server/src/test-support/two-member-instance'
import { type DaemonProcessHandle, startDaemonProcess } from './daemon-restart-harness'

const MESSAGES = 130
let instance: TwoMemberInstance
let child: DaemonProcessHandle | undefined
let supervisor: MachineSupervisorConnection | undefined
let dir: string
let work: string
let machineId: MachineId
let alice: UserId
let client: Awaited<ReturnType<TwoMemberInstance['as']>>['trpc']

/** A chat as Claude Code keeps it on the machine. */
function claudeFile(home: string, nativeId: string): void {
  const folder = join(home, '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(folder, { recursive: true })
  const lines = Array.from({ length: MESSAGES }, (_, n) =>
    JSON.stringify({
      type: n % 2 === 0 ? 'user' : 'assistant',
      uuid: `${nativeId}-${n}`,
      sessionId: nativeId,
      cwd: work,
      timestamp: new Date(Date.UTC(2026, 10, 1) + n * 1000).toISOString(),
      message:
        n % 2 === 0
          ? { role: 'user', content: `${nativeId} says ${n}` }
          : { role: 'assistant', content: [{ type: 'text', text: `${nativeId} says ${n}` }] },
    }),
  )
  writeFileSync(join(folder, `${nativeId}.jsonl`), `${lines.join('\n')}\n`)
}

const store = () => instance.handle.registry.sessionStore

async function mirror(on: boolean): Promise<void> {
  const settings = instance.handle.registry.services.settings
  await settings.setSettingsFor(alice, {
    ...(await settings.getSettings()),
    transcripts: { mirror: on },
  })
}

/** An older chat of the machine: its row, with nothing of it stored. */
async function older(nativeId: string): Promise<SessionId> {
  const id = asSessionId(`session-${nativeId}`)
  await instance.handle.registry.issues.reports.store.serverWriter.commit({
    write: async (scope) =>
      await seedSessionRow(store(), scope, {
        id,
        ownerUserId: alice,
        agentKind: 'claude-code',
        cwd: work,
        title: nativeId,
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: 'claude-session',
        resumeValue: nativeId,
        status: 'hibernated',
        exitCode: null,
        durableLabel: `podium-${id}`,
        createdAt: '2026-11-01T00:00:00.000Z',
        finalActivityAt: '2026-11-01T00:10:00.000Z',
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
      }),
  })
  return id
}

const page = async (sessionId: SessionId, anchor?: string) =>
  await client.sessions.transcriptRead.query({
    sessionId,
    direction: 'before',
    limit: 50,
    ...(anchor ? { anchor } : {}),
  })

/** The whole chat, as an app pages it: each message's text and number, oldest first. */
async function whole(sessionId: SessionId): Promise<{ text: string; seq: number | undefined }[]> {
  const rows: { text: string; seq: number | undefined }[] = []
  let anchor: string | undefined
  for (;;) {
    const read = await page(sessionId, anchor)
    rows.unshift(...read.items.map((item) => ({ text: item.text, seq: item.seq })))
    if (!read.hasMore) return rows
    anchor = read.head
  }
}

async function stored(sessionId: SessionId): Promise<number> {
  let rows = 0
  for (const table of ['chat_items', 'chat_packs', 'chat_bodies'])
    rows += (
      await storeSql(store()).all(
        sql`SELECT 1 FROM ${sql.identifier(table)} WHERE session_id = ${sessionId}`,
      )
    ).length
  return rows
}

beforeAll(async () => {
  instance = await startTwoMemberInstance()
  alice = await firstAdminMemberId(store())
  dir = mkdtempSync(join(tmpdir(), 'transcripts-off-'))
  work = join(dir, 'work')
  const home = join(dir, 'home')
  const state = join(dir, 'state')
  for (const path of [work, home, state]) mkdirSync(path, { recursive: true })
  claudeFile(home, 'native-one')
  claudeFile(home, 'native-two')
  ensureInstanceStateIdentity({ instanceId: 'transcripts-off', dir: state })
  client = (await instance.as('alice')).trpc
  const { code } = await client.machines.pairingCode.mutate({})
  const supervisorState = loadSupervisorState(state)
  supervisorState.assignment = { server: false, agentExecution: true }
  supervisorState.generation = 1
  saveSupervisorState(state, supervisorState)
  supervisor = createMachineSupervisorConnection({
    serverUrl: `ws://127.0.0.1:${instance.handle.port}`,
    stateDir: state,
    state: supervisorState,
    pairCode: code,
    name: 'transcripts-off',
    build: { appVersion: 'fixture', wireSchemaDigest: wireSchemaDigest(), supervisorGeneration: 1 },
    deliveryCaps: [],
    report: () => ({
      server: { policy: 'disabled', state: 'stopped', observedAt: new Date().toISOString() },
      agentExecution: {
        policy: 'enabled',
        state: 'available',
        observedAt: new Date().toISOString(),
      },
    }),
    onGrant: () => {},
    liveDirectory: true,
  })
  supervisor.start()
  expect(await supervisor.waitUntilConnected(15_000)).toBe(true)
  machineId = loadIdentity({ dir: state }).machineId
  // The copy of the event log's items, which an update schedules, has finished.
  await store().database.jobs.cancel(store().workspaceId, CHAT_COPY_RUNTIME_ITEMS.kind, '')
  await mirror(false)
  await older('native-one')
  child = await startDaemonProcess({
    dir,
    inheritEnv: false,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      NODE_ENV: 'test',
      PODIUM_DEVELOPMENT: '1',
      HOME: home,
      PODIUM_STATE_DIR: state,
      // Where the daemon reads the harnesses' files.
      PODIUM_AGENT_HOME: home,
      PODIUM_INSTANCE: 'transcripts-off',
      PODIUM_NO_RELAY: '1',
      XDG_CONFIG_HOME: join(dir, 'xdg-config'),
      XDG_CACHE_HOME: join(dir, 'xdg-cache'),
      XDG_DATA_HOME: join(dir, 'xdg-data'),
    },
    options: {
      serverUrl: `ws://127.0.0.1:${instance.handle.port}`,
      identityDir: state,
      backend: 'none',
      discovery: { background: false, homeDir: home, cachePath: join(dir, 'discovery.db') },
      metrics: { background: false },
      hooks: { port: 0, settingsDir: join(dir, 'hooks') },
      agentRelay: { port: 0 },
    },
  })
  await vi.waitFor(
    () => expect(instance.handle.registry.live.machines.linkedHere(machineId)).toBe(true),
    { timeout: 25_000 },
  )
}, 90_000)

afterAll(async () => {
  await child?.stop()
  supervisor?.close()
  await instance?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it('off: read from the machine and not copied; on: copied, the same messages; off and gone: said', async () => {
  const setting = { machineId, scope: 'machine', scopeId: machineId } as const
  const heldOff = async () =>
    await store().machineSettingState.get({ ...setting, key: TRANSCRIPT_COPIES_SETTING_KEY })
  // The daemon has the setting, and has had its look at what to copy.
  await vi.waitFor(async () => expect((await heldOff())?.sentRevision).toBe(1), { timeout: 20_000 })
  const one = asSessionId('session-native-one')
  expect(await page(one)).toMatchObject({ onMachine: 'more', hasMore: true })
  const read = await whole(one)
  expect(read).toHaveLength(MESSAGES)
  expect(read[0]?.text).toBe('native-one says 0')
  expect(read.at(-1)).toEqual({ text: `native-one says ${MESSAGES - 1}`, seq: 0 })
  expect(await stored(one)).toBe(0)

  await mirror(true)
  await vi.waitFor(
    async () => expect((await store().sessions.getSession(one))?.historyState).toBe('done'),
    { timeout: 30_000 },
  )
  expect(await stored(one)).toBeGreaterThan(0)
  expect(await whole(one)).toEqual(read)

  await mirror(false)
  await vi.waitFor(async () => expect((await heldOff())?.sentRevision).toBe(1), { timeout: 20_000 })
  // A chat whose file the harness deleted says so.
  expect(await page(await older('native-deleted'))).toMatchObject({
    items: [],
    onMachine: 'unreadable',
  })
  const two = await older('native-two')
  await child?.stop()
  child = undefined
  await vi.waitFor(
    () => expect(instance.handle.registry.live.machines.linkedHere(machineId)).toBe(false),
    { timeout: 20_000 },
  )
  expect(await page(two)).toMatchObject({ items: [], hasMore: false, onMachine: 'offline' })
  // What was copied while it was on is still there without the machine.
  expect(await whole(one)).toEqual(read)
  expect(await stored(two)).toBe(0)
}, 120_000)
