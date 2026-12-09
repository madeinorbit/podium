/**
 * ATTACHING A FAKE DAEMON THE WAY A REAL ONE ARRIVES (POD-3374).
 *
 * `attachDaemon` marks the machine's inventory PENDING (`modules/machines/service.ts`):
 * a persisted inventory describes the PREVIOUS connection, so until the daemon that
 * just attached reports, `listMachines` omits the field and every spawn on that
 * machine is refused with `inventory-unavailable` — "machine 'X' is still probing
 * whether <agent> is installed".
 *
 * A real daemon closes that window itself: it pushes an `inventoryReport` right
 * after the handshake, and the spawn path waits for it (`waitForInventory`). A
 * fixture that writes `store.machines.setMachineInventory` and then attaches never
 * closes it, so the machine sits "still probing" for the rest of the test and the
 * guard refuses — correctly. The fixture is the thing that is wrong, and this is
 * the report it was missing.
 *
 * WHY THE PORT AND NOT `routeDaemonFrame`. The frame would be the more literal
 * spelling, but routing is deliberately fire-and-forget ("a frame is delivered,
 * not answered" — `gateway/daemon-mux.ts`), so a fixture cannot await the
 * recording it triggers, and the only public way to wait for it,
 * `waitForInventory`, sends an `inventoryRequest` control frame into the very
 * message list these tests assert on. So this calls the port that
 * `inventoryReport` dispatches to — `DISPATCH.inventoryReport` in
 * `gateway/daemon-mux.ts` is `ports.machines.recordInventory(principal.machine,
 * msg.inventory)`, this line and nothing else — and awaits it. Same effect, no
 * injected frame, no scheduling race.
 */

import { asMachineId, HarnessAgent, type Inventory, type MachineId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, CAP_REPO_ROOT_CHECK, CAP_SESSION_ACCESS } from '@podium/protocol'
import { CAP_MACHINE_COMMANDS_V1 } from '@podium/protocol/daemon'
import { type DaemonLink, IN_PROCESS_DAEMON_LINK } from '../gateway/daemon-link-kind'
import type { DaemonControlPeer } from '../gateway/daemon-ports'
import type { SessionRegistry } from '../relay'
import { confirmingRetirement, withSessionRuns } from './host-daemon'
import { TEST_DAEMON_DATABASE_ID } from './machine-reports'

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
 * Attach a fake daemon AND file the inventory report a real one would send. It
 * also confirms process retirement the way a real daemon does (see
 * `confirmingRetirement`); pass `confirmRetirement: false` for a test about an
 * unconfirmed retirement.
 */
export async function attachDaemonWithInventory(
  registry: SessionRegistry,
  machineId: MachineId | string,
  transport: DaemonControlPeer = () => {},
  inventory: Inventory = fixtureInventory(),
  opts: { confirmRetirement?: boolean; caps?: readonly string[]; link?: DaemonLink } = {},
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
  const peer =
    opts.confirmRetirement === false ? running : confirmingRetirement(registry, machineId, running)
  // As the socket accept path does: the link first, then the attach.
  registry.daemonLinks.connected(asMachineId(machineId), opts.link ?? IN_PROCESS_DAEMON_LINK, peer)
  await registry.gateway.attachDaemon(machineId, peer, caps)
  if (commands) {
    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'machineCommandsReceived',
      databaseId: TEST_DAEMON_DATABASE_ID,
      epoch: 0,
      mark: 0,
    })
  }
  await registry.modules.machines.recordInventory(asMachineId(machineId), inventory)
}
