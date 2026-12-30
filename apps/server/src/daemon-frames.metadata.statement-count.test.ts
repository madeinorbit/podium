// POD-6789: two model-table builds replace the stored-copy comparison; source queue and registry writes publish atomically. Pins measured at both fixture sizes on the agents VM.
/**
 * The daemon frames `daemon-frames.statement-count.test.ts` left out run a
 * fixed number of statements too, whatever the number of sessions on the
 * server, of machines in the fleet, or of items in the frame [POD-6227,
 * server-data rule 8]: terminal output in a batch, a terminal title, a host
 * sample as the daemon sends it (with its readiness), and an inventory report. The
 * title is a `sessionTitle` machine report since POD-7671; the model a `sessionModel` one since
 * POD-8002.
 * Each pin is proven armed: a read per row planted on the frame's own path
 * fails it.
 */
import { asMachineId, firstAdminMemberId, type SessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import type { SessionStore } from './store'
import { fixtureInventory } from './test-support/daemon-inventory'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportHandshake, reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import {
  expectArmed,
  expectConstantStatements,
  quietBackgroundWork,
  type StatementPin,
  settledCommand,
  settledOperation,
} from './test-support/statement-count'

interface Fixture {
  store: SessionStore
  reg: SessionRegistry
  ids: SessionId[]
}

/** `size` bound Claude Code sessions, and `size` other machines in the fleet. */
async function fixture(size: number): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  // Pin one inbound frame, with no unrelated timer-driven ledger/queue/file
  // sweeps. On a remote engine those can otherwise overlap the counted window.
  const reg = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    rehearseBoot: true,
  })
  await settledCommand(() => attachHostDaemon(reg, () => {}))
  await quietBackgroundWork(reg)
  // Complete the normal startup cursor load explicitly; later frames still
  // exercise the live durable board projection and all of its statements.
  await reg.live.sessions.runtimeGateway.replayBoardProjection()
  const owner = await firstAdminMemberId(store)
  for (let i = 0; i < size; i++) {
    await settledCommand(() =>
      store.machines.upsertMachine({
        id: asMachineId(`mach_other_${i}`),
        name: `Other ${i}`,
        hostname: `other-${i}`,
        tokenHash: `token-${i}`,
        ownerUserId: owner,
        assignment: { server: false, agentExecution: true },
      }),
    )
  }
  const ids: SessionId[] = []
  for (let i = 0; i < size; i++) {
    const { sessionId } = await settledCommand(() =>
      reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: `/w${i}`,
      }),
    )
    await settledOperation(() =>
      reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'bind',
        sessionId,
        cmd: 'claude',
        cwd: `/w${i}`,
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
      } as never),
    )
    ids.push(sessionId)
  }
  // The report handshake (POD-7725) happens once per connect, not per report: outside the count.
  await reportHandshake(reg, reg.sessionStore.hostMachine!.id)
  await settle(reg)
  // POD-7681: finish setup's parking-fact refresh before counting a metadata frame's own work.
  await reg.parkingFacts.refresh(ids)
  return { store, reg, ids }
}

/** Let unawaited bus reactions and the coalesced broadcast finish (as in daemon-frames). */
async function settle(reg: SessionRegistry): Promise<void> {
  await reg.changeLedger.authority.settled()
  await settledOperation(() => reg.live.sessions.flushBroadcasts())
  await reg.changeLedger.authority.settled()
}

const route = async (f: Fixture, frame: unknown) => {
  await settledOperation(() =>
    f.reg.gateway.routeDaemonFrame(f.reg.sessionStore.hostMachine!.id, frame as never),
  )
  await settle(f.reg)
}

const pin = (
  name: string,
  run: (f: Fixture, size: number) => Promise<unknown>,
  check?: (f: Fixture, size: number) => Promise<void>,
): StatementPin<Fixture> => ({
  name,
  setup: fixture,
  target: (f) => f.store,
  run,
  ...(check
    ? { check: async (_result: unknown, f: Fixture, size: number) => await check(f, size) }
    : {}),
  teardown: async (f) => {
    await f.reg.dispose()
    await f.store.close()
  },
})

/**
 * Plant a read per session of the fixture in front of `method` of the object
 * `owner` picks (the gateway's frame router by default), so the planted loop
 * runs on the frame's path, inside the counted window.
 */
const plantPerSession =
  (method: string, owner: (f: Fixture) => object = (f) => f.reg.gateway) =>
  (f: Fixture): (() => void) => {
    const target = owner(f) as Record<string, (...args: unknown[]) => unknown>
    const original = target[method]!.bind(target)
    const spy = vi.spyOn(target, method).mockImplementation(async (...args: unknown[]) => {
      for (const id of f.ids) await f.store.sessions.getSession(id)
      return await original(...args)
    })
    return () => spy.mockRestore()
  }

const hostSample = () => ({
  type: 'hostMetrics',
  hostname: 'test',
  sampledAt: new Date().toISOString(),
  memory: {
    totalBytes: 8_000_000_000,
    availableBytes: 6_000_000_000,
    swapTotalBytes: 0,
    swapFreeBytes: 0,
  },
  load: { one: 0.1, five: 0.1, fifteen: 0.1, cpuCount: 8 },
  daemonReadiness: { state: 'ready', reason: 'test', quarantinedBindings: 0 },
})

/** A provisioned machine's report, with as many tools as the size so its own length is a dimension too. */
const inventory = (size: number, version: string) =>
  fixtureInventory({
    tools: Array.from({ length: size }, (_, i) => ({
      name: `tool-${i}`,
      installed: true,
      version,
    })),
  })

describe('daemon frames, the rest: pinned statement counts at 5 and 200', () => {
  // Output is counted in memory and written by the activity flush, which
  // daemon-frames.statement-count.test.ts pins.
  const batch = pin(
    'agentFrameBatch',
    async (f, size) =>
      await route(f, {
        type: 'agentFrameBatch',
        sessionId: f.ids[0],
        frames: Array.from({ length: size }, () => 'QQ=='),
      }),
  )

  it('agentFrameBatch with as many frames as the size touches no table', async () => {
    await expectConstantStatements(batch, 0)
  })

  it('agentFrameBatch pin is armed', async () => {
    await expectArmed(batch, 0, plantPerSession('routeDaemonFrame'))
  })

  // POD-7671: the title is a `sessionTitle` value report in a batch of its own.
  const title = pin(
    'sessionTitle',
    async (f) => {
      await settledOperation(() =>
        reportToServer(f.reg, f.reg.sessionStore.hostMachine!.id, 'sessionTitle', {
          sessionId: f.ids[0]!,
          title: 'Fixing the parser',
          source: 'osc',
        }),
      )
      await settle(f.reg)
    },
    async (f) =>
      expect((await f.store.sessions.getSession(f.ids[0]!))?.title).toBe('Fixing the parser'),
  )

  // The write of the session row and its projection pass and publication.
  // POD-6341, measured on the polaris VM (statement lists diffed against the
  // integration branch's base): 10 -> 9, the projection pass no longer reads
  // the session's grants (#92da1c94; sessions are private, design §2.3,
  // POD-6283).
  it('title of one session among many', async () => {
    // POD-6920: derived change capture (no build before the write; one drain after it): title 22 -> 15.
    // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 15 -> 14.
    // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 14 -> 13.
    // POD-7671: a `sessionTitle` value report in a batch of its own on the machine report
    // mechanism (+4 per batch, as POD-7725 measured for sessionAgentState); the lock is a column
    // of the same row upsert: 13 -> 17.
    // POD-7843: the mail re-check after a saved change is a local refresh now, outside the counted operation: 17 -> 15.
    // POD-8225 (52c1998612): the applied value report's durable per-key receipt upsert in
    // `machine_report_values`, required for safe parked-report replay: 15 -> 16.
    // The integration branch's row/query merges: 16 -> 15.
    await expectConstantStatements(title, 15)
  })

  it('title pin is armed', async () => {
    await expectArmed(title, 17, plantPerSession('routeDaemonFrame'))
  })

  // POD-8002: the model is a `sessionModel` value report (the mode and the colour take the same
  // path): the session row written through its setter, in a batch of its own.
  const model = pin(
    'sessionModel',
    async (f) => {
      await settledOperation(() =>
        reportToServer(f.reg, f.reg.sessionStore.hostMachine!.id, 'sessionModel', {
          sessionId: f.ids[0]!,
          model: 'claude-opus-5',
          effort: 'high',
        }),
      )
      await settle(f.reg)
    },
    async (f) =>
      expect((await f.store.sessions.getSession(f.ids[0]!))?.observedModel).toBe('claude-opus-5'),
  )

  it('sessionModel of one session among many', async () => {
    // POD-8225 (52c1998612): the applied value report's durable per-key receipt upsert in
    // `machine_report_values`: 15 -> 16.
    // The integration branch's row/query merges: 16 -> 15.
    await expectConstantStatements(model, 15)
  })

  it('sessionModel pin is armed', async () => {
    await expectArmed(model, 17, plantPerSession('routeDaemonFrame'))
  })

  const metrics = pin('hostMetrics', async (f) => await route(f, hostSample()))

  // The sample's own reads are pinned in relay.host-sample.statement-count.test.ts;
  // the readiness is held in memory and announced with the machines. No process that
  // writes serves saved data any more (POD-7769), so no serving-edge read joins it either.
  it('hostMetrics as the daemon sends it, with its readiness', async () => {
    // POD-7681: daemon-decided hibernation removes the server's reap scan; only the machine name is read: 2 -> 1.
    await expectConstantStatements(metrics, 1)
  })

  it('hostMetrics pin is armed', async () => {
    // POD-7681: the host sample now reads only its machine row: 2 -> 1.
    await expectArmed(metrics, 1, plantPerSession('routeDaemonFrame'))
  })

  const report = (version: string) =>
    pin(
      `machineInventory report (${version})`,
      async (f, size) => {
        // No process that writes serves saved data (POD-7769): nothing is published here.
        // The inventory is a machine report (POD-8005), applied in its batch's transaction.
        await reportToServer(
          f.reg,
          f.reg.sessionStore.hostMachine!.id,
          'machineInventory',
          inventory(size, version),
        )
      },
      async (f, size) => {
        expect(
          (await f.store.machines.getMachine(f.store.hostMachine!.id))?.inventory?.tools,
        ).toEqual(inventory(size, version).tools)
      },
    )

  // POD-8005, measured on a VM lane on both engines: the same 17 statements run, but on Postgres
  // the committed change reaches the feed's catch-up (the changes-with-prior read and the machine
  // record read) through the log tail, after the counted operation; on SQLite the in-process wake
  // runs them inside it.
  const INVENTORY_CHANGE = {
    // POD-8225 (52c1998612): the applied value report's durable per-key receipt upsert in
    // `machine_report_values`, required for safe parked-report replay: +1 on both engines
    // (sqlite 22 -> 23, pg 20 -> 21).
    // POD-9336: sandboxSignInReported checks cloud_machines once on every report.
    sqlite: 24,
    pg: 22,
    reason:
      "Postgres's log tail runs the change's catch-up reads (changes with prior, the machine record) after the operation; SQLite's in-process wake runs them inside it.",
  } as const

  // The row's write, the machine projection's publication and the machine
  // broadcast, which reads the fleet once whatever its size. POD-6218: the
  // earliest admin and its settings once per operation: 19 -> 17.
  // POD-6341, measured on the polaris VM (statement lists diffed against the
  // integration branch's base): 17 -> 16. The projection now names the
  // machine's custodian (POD-6291 9dd00e1e43), read from its custody edge (+1
  // grants read). The report no longer appends the machine's change (-1
  // `changes`, -1 `change_latest`): the projection names no tools, so the
  // published row is likely equal to the one already installed (inferred, not
  // traced). One more `meta` read (+1) is measured and not yet attributed.
  // POD-8005, measured on a VM lane: the inventory is a machine report. Its batch reads and
  // raises the machine's report heads (+2) and reads the saved inventory to skip an equal one
  // (+1); the frame path's own reads it replaced are gone (-2): 16 -> 17.
  it('a machineInventory report that changes the machine', async () => {
    // Exact tool/version checks above prevent a skipped write from satisfying it.
    // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 33 -> 32.
    // Removing the retired harness-default initializer removes its preference
    // reads/writes and second commit: 32 -> 16, at both fleet sizes.
    // The current machine projection reads quota and checkout reach/loss. Inventory
    // completion also checks credential-sign-in and native-login attempts: five fixed
    // statements beyond the older 17/15 pin, independent of the fleet's size.
    await expectConstantStatements(report('1.0.0'), INVENTORY_CHANGE)
  })

  it('a machineInventory report that repeats the saved one', async () => {
    await expectConstantStatements(
      {
        ...report('1.0.0'),
        name: 'machineInventory report (repeat)',
        setup: async (size) => {
          const f = await fixture(size)
          await settledOperation(() =>
            reportToServer(
              f.reg,
              f.reg.sessionStore.hostMachine!.id,
              'machineInventory',
              inventory(size, '1.0.0'),
            ),
          )
          // The first report's change reaches the change log's readers after its commit; on
          // Postgres that delivery is asynchronous and would land inside the counted repeat.
          await f.store.database.wakeUps.settled()
          await settle(f.reg)
          return f
        },
      },
      // POD-6920: derived change capture (no build before the write; one drain after it): 18 -> 8.
      // The retired initializer's five reads are gone on a repeated report: 8 -> 3.
      // POD-8005, measured on a VM lane on both engines, with the first report settled before
      // counting: the report heads' read and saved-through write and the saved inventory's read;
      // no machine write: 3 -> 3. (An earlier 4 counted a grants read left over from the setup.)
      // Equal inventory now also checks both credential completion tables (3 -> 5).
      // POD-8225 (52c1998612): the second report has a new seq, so it applies again and stamps
      // its durable per-key receipt in `machine_report_values`: 5 -> 6.
      // The sandbox sign-in check runs even for identical inventory (POD-9336).
      7,
    )
  })

  it('machineInventory report pin is armed', async () => {
    await expectArmed(
      report('1.0.0'),
      INVENTORY_CHANGE,
      plantPerSession('setMachineInventory', (f) => f.store.machines),
    )
  })
})
