/**
 * ATTACHING A FAKE DAEMON THE WAY A REAL ONE ARRIVES (POD-3374, POD-8005).
 *
 * A machine's inventory and its served harness descriptors are two machine reports
 * (`machineInventory`, `machineHarnessDescriptors`): a real daemon reports them when they change,
 * and the server saves them on the machine row. A fixture that attaches a daemon feeds the same
 * two reports, through the same mechanism (`reportToServer`), and waits until they are saved.
 */

import { asMachineId, HarnessAgent, type Inventory, type MachineId } from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_REPO_ROOT_CHECK,
  CAP_SESSION_ACCESS,
  type HarnessDescriptorWire,
} from '@podium/protocol'
import { CAP_MACHINE_COMMANDS_V1 } from '@podium/protocol/daemon'
import { type DaemonLink, IN_PROCESS_DAEMON_LINK } from '../gateway/daemon-link-kind'
import type { DaemonControlPeer } from '../gateway/daemon-ports'
import type { SessionRegistry } from '../live/relay'
import { holdInProcessLink, withSessionRuns } from './host-daemon'
import { reportToServer, TEST_DAEMON_DATABASE_ID } from './machine-reports'

/**
 * What a fully provisioned machine reports: every harness kind installed and
 * logged in. Fixtures that care about a specific agent's absence must say so by
 * passing their own inventory — this default deliberately refuses nothing, so a
 * test that fails does so on its own subject.
 */
export function fixtureInventory(over: Partial<Inventory> = {}): Inventory {
  return {
    os: 'linux',
    arch: 'x64',
    agents: HarnessAgent.options.map((kind) => ({
      kind,
      installed: true,
      login: { state: 'in' as const },
    })),
    tools: [],
    ...over,
  }
}

/**
 * Feed a machine's inventory, and its served descriptors, as the machine's daemon reports them
 * (POD-8005), and wait until the server saved both.
 */
export async function reportInventoryToServer(
  registry: SessionRegistry,
  machineId: MachineId | string,
  inventory: Inventory = fixtureInventory(),
  descriptors: readonly HarnessDescriptorWire[] = [],
): Promise<void> {
  const refused = await reportToServer(registry, machineId, 'machineInventory', inventory)
  if (refused) throw new Error(`the server refused the inventory report: ${refused}`)
  const refusedDescriptors = await reportToServer(
    registry,
    machineId,
    'machineHarnessDescriptors',
    {
      descriptors: [...descriptors],
    },
  )
  if (refusedDescriptors) {
    throw new Error(`the server refused the descriptors report: ${refusedDescriptors}`)
  }
}

/**
 * Attach a fake daemon AND feed the inventory report a real one would send.
 */
export async function attachDaemonWithInventory(
  registry: SessionRegistry,
  machineId: MachineId | string,
  transport: DaemonControlPeer = () => {},
  inventory: Inventory = fixtureInventory(),
  opts: {
    caps?: readonly string[]
    link?: DaemonLink
    /** A real server writes its own routable link row; a lone registry needs a fixture row. */
    linkRows?: 'process'
  } = {},
): Promise<void> {
  // A daemon of this build takes a session's credential (`CAP_SESSION_ACCESS`), checks a root
  // against its repository (`CAP_REPO_ROOT_CHECK`) and runs machine commands: a session's
  // start is one (POD-7758), and this daemon runs it as `host-daemon`'s does. It answers
  // machine queries (POD-8022) too.
  const caps = opts.caps ?? [
    CAP_SESSION_ACCESS,
    CAP_REPO_ROOT_CHECK,
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_QUERIES_V1,
  ]
  const commands = caps.includes(CAP_MACHINE_COMMANDS_V1)
  const running = commands ? withSessionRuns(registry, machineId, transport) : transport
  const peer = running
  // As the socket accept path does: the link first, then the attach.
  registry.daemonLinks.connected(asMachineId(machineId), opts.link ?? IN_PROCESS_DAEMON_LINK, peer)
  await registry.gateway.attachDaemon(machineId, peer, caps)
  if (opts.linkRows === 'process') {
    const deadline = Date.now() + 5_000
    for (;;) {
      const row = await registry.sessionStore.machineLinks.of(asMachineId(machineId))
      if (row && row.address !== 'in-process') break
      if (Date.now() >= deadline) throw new Error('the server never published its daemon link row')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  } else {
    await holdInProcessLink(registry, asMachineId(machineId))
  }
  if (commands) {
    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'machineCommandsReceived',
      databaseId: TEST_DAEMON_DATABASE_ID,
      epoch: 0,
      mark: 0,
    })
  }
  await reportInventoryToServer(registry, machineId, inventory)
}
