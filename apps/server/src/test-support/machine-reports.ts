/**
 * SENDING MACHINE REPORTS TO A SERVER IN A TEST (POD-7725), the way a daemon does: the
 * handshake once per server and machine, then each report in a batch of its own with the next
 * number. Resolves once the server saved it, with what the server answered.
 *
 * For tests that hand a server a report and look at what it did. A test of the mechanism itself
 * (numbers, epochs, refusals) sends the frames by hand.
 */
import type {
  ConversationDiagnosticWire,
  ConversationDiscoveryWire,
  MachineId,
} from '@podium/model'
import type {
  ControlMessage,
  DaemonMessage,
  MachineReportBody,
  MachineReportKindName,
  MachineReportRefusal,
} from '@podium/protocol/daemon'
import type { SessionRegistry } from '../live/relay'
import { agentStateBody, type RuntimeStateReport, reportBody } from './agent-state-body'

/** A kind's body as a test states it: an agent state may be in its old form. */
type StatedBody<K extends MachineReportKindName> =
  | MachineReportBody<K>
  | (K extends 'sessionAgentState' ? RuntimeStateReport : never)

interface Link {
  epoch: number
  seq: number
}

const links = new WeakMap<object, Map<string, Promise<Link>>>()

/** The database id a test daemon states. */
export const TEST_DAEMON_DATABASE_ID = 'test-daemon-database'

async function linkOf(registry: SessionRegistry, machineId: MachineId | string): Promise<Link> {
  let byMachine = links.get(registry)
  if (!byMachine) {
    byMachine = new Map()
    links.set(registry, byMachine)
  }
  const held = byMachine.get(machineId)
  if (held) return await held
  // The fixture's run-result report can race a test's first value. Publish the pending
  // handshake before awaiting it, so both allocate from the same report history.
  const opening = (async (): Promise<Link> => {
    await registry.gateway.routeDaemonFrame(machineId as MachineId, {
      type: 'machineReportsState',
      databaseId: TEST_DAEMON_DATABASE_ID,
      epoch: 0,
      issued: 0,
      confirmed: 0,
      waiting: 0,
    })
    await registry.machineReports.settled()
    const heads = await registry.sessionStore.machineReports.heads(
      machineId as MachineId,
      Date.now(),
    )
    return { epoch: heads.epoch, seq: heads.savedThrough }
  })()
  byMachine.set(machineId, opening)
  try {
    return await opening
  } catch (error) {
    byMachine.delete(machineId)
    throw error
  }
}

/**
 * Send one report as the machine's daemon would, and wait until the server saved it. Returns
 * the refusal, when the server refused it.
 */
export async function reportToServer<K extends MachineReportKindName>(
  registry: SessionRegistry,
  machineId: MachineId | string,
  kind: K,
  body: StatedBody<K>,
): Promise<MachineReportRefusal | undefined> {
  return await reportAnyToServer(registry, machineId, kind, body)
}

/** {@link reportToServer} for any kind name and body, the unknown and malformed ones included. */
export async function reportAnyToServer(
  registry: SessionRegistry,
  machineId: MachineId | string,
  kind: string,
  body: unknown,
): Promise<MachineReportRefusal | undefined> {
  const link = await linkOf(registry, machineId)
  link.seq += 1
  const seq = link.seq
  const refusals = registry.machineReports.counters().kinds[kind]?.refused ?? {}
  const before = Object.values(refusals).reduce((sum, n) => sum + (n ?? 0), 0)
  await registry.gateway.routeDaemonFrame(machineId as MachineId, {
    type: 'machineReports',
    epoch: link.epoch,
    items: [{ seq, kind, body: reportBody(kind, body) }],
  })
  await registry.machineReports.settled()
  const after = registry.machineReports.counters().kinds[kind]?.refused ?? {}
  if (Object.values(after).reduce((sum, n) => sum + (n ?? 0), 0) === before) return undefined
  for (const [reason, n] of Object.entries(after)) {
    if ((n ?? 0) > ((refusals as Record<string, number | undefined>)[reason] ?? 0))
      return reason as MachineReportRefusal
  }
  return undefined
}

/** Send several reports as ONE batch, as a daemon does, and wait until the server saved it. */
export async function reportBatchToServer(
  registry: SessionRegistry,
  machineId: MachineId | string,
  reports: readonly {
    readonly kind: MachineReportKindName
    readonly body: unknown
    readonly removed?: true
    readonly restated?: true
  }[],
): Promise<void> {
  const link = await linkOf(registry, machineId)
  const items = reports.map((report) => {
    link.seq += 1
    return { ...report, body: reportBody(report.kind, report.body), seq: link.seq }
  })
  await registry.gateway.routeDaemonFrame(machineId as MachineId, {
    type: 'machineReports',
    epoch: link.epoch,
    items,
  })
  await registry.machineReports.settled()
}

/**
 * Apply one `sessionAgentState` report as the batch path does (the session's write turn held,
 * one transaction, the reactions after it), without a report link. For harnesses whose machine
 * has a real daemon attached: a second report link would start a new epoch under that daemon.
 */
export async function applySessionAgentState(
  registry: SessionRegistry,
  machineId: MachineId | string,
  body: StatedBody<'sessionAgentState'>,
): Promise<void> {
  const sessions = registry.live.sessions.machineReports
  await sessions.hold(
    [body.sessionId],
    [body.sessionId],
    () =>
      registry.sessionStore.transact(() =>
        sessions.agentState(machineId as MachineId, agentStateBody(body)),
      ),
    async (after) => {
      await after?.()
    },
  )
}

/** A test daemon's link, as a core-process test holds it. */
export interface ReportLink {
  send(message: DaemonMessage): void
  waitFor<T extends ControlMessage>(
    matches: (frame: ControlMessage) => frame is T,
    timeoutMs?: number,
  ): Promise<T>
}

/**
 * A TEST DAEMON'S REPORT HISTORY (POD-7725), for tests that play the daemon on a raw socket: the
 * numbers it gave out, its epoch and what the server confirmed, kept across reconnects as a
 * daemon's database keeps them.
 */
export function daemonReportHistory(databaseId: string) {
  let epoch = 0
  let issued = 0
  let confirmed = 0
  let link: ReportLink | undefined
  let handshakes = 0
  /** Reports saved while no link was up (`save`), numbered, sent after the next handshake. */
  let waiting: { seq: number; kind: string; body?: unknown }[] = []
  const linkOf = (): ReportLink => {
    if (!link) throw new Error('no report link: call attach first')
    return link
  }
  return {
    get epoch() {
      return epoch
    },
    /** A new connection: state the history, and take the server's answer. */
    async attach(
      next: ReportLink,
    ): Promise<Extract<ControlMessage, { type: 'machineReportsResume' }>> {
      link = next
      handshakes += 1
      const mine = handshakes
      next.send({
        type: 'machineReportsState',
        databaseId,
        epoch,
        issued,
        confirmed,
        waiting: waiting.length,
      })
      const resume = await next.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineReportsResume' }> =>
          frame.type === 'machineReportsResume',
      )
      if (mine !== handshakes) throw new Error('a second attach overtook this one')
      // As the daemon does: a new epoch keeps what waits and starts its confirmed count over.
      epoch = resume.epoch
      confirmed = resume.through
      return resume
    },
    /**
     * Save reports while no link is up, as a daemon stores them on its own disk: numbered now,
     * sent by {@link flush} after the next handshake.
     */
    save(items: ReadonlyArray<{ kind: string; body?: unknown }>): { through: number } {
      for (const item of items) waiting.push({ seq: ++issued, ...item })
      return { through: issued }
    },
    /** How many saved reports wait for a link. */
    get waiting() {
      return waiting.length
    },
    /**
     * Send what {@link save} kept, in one batch, after the handshake; the server's answer, or
     * undefined when nothing waited above what it already saved.
     */
    async flush(): Promise<Extract<ControlMessage, { type: 'machineReportsSaved' }> | undefined> {
      const due = waiting.filter((item) => item.seq > confirmed)
      waiting = []
      if (due.length === 0) return undefined
      return await this.sendNumbered(due)
    },
    /** Send reports in one batch with the next numbers, and wait until the server saved them. */
    async send(
      items: ReadonlyArray<{ kind: string; body?: unknown; removed?: true; restated?: true }>,
    ): Promise<Extract<ControlMessage, { type: 'machineReportsSaved' }>> {
      const numbered = items.map((item) => ({ seq: ++issued, ...item }))
      return await this.sendNumbered(numbered)
    },
    /** Send a batch with numbers of the test's choosing (a repeat, or a gap). */
    async sendNumbered(
      items: ReadonlyArray<{
        seq: number
        kind: string
        body?: unknown
        removed?: true
        restated?: true
      }>,
    ): Promise<Extract<ControlMessage, { type: 'machineReportsSaved' }>> {
      const top = Math.max(...items.map((item) => item.seq))
      issued = Math.max(issued, top)
      linkOf().send({
        type: 'machineReports',
        epoch,
        items: items.map((item) =>
          'body' in item ? { ...item, body: reportBody(item.kind, item.body) } : item,
        ),
      })
      const saved = await linkOf().waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineReportsSaved' }> =>
          frame.type === 'machineReportsSaved' && frame.epoch === epoch && frame.through >= top,
      )
      confirmed = Math.max(confirmed, saved.through)
      return saved
    },
  }
}

/** Run the report handshake for `machineId` now, so a later report is measured on its own. */
export async function reportHandshake(
  registry: SessionRegistry,
  machineId: MachineId | string,
): Promise<void> {
  await linkOf(registry, machineId)
}

/**
 * A machine's inventory and served descriptors as the two reports its daemon sends (POD-8005),
 * for {@link daemonReportHistory}'s `send`.
 */
export function inventoryValueItems(
  inventory: MachineReportBody<'machineInventory'>,
  descriptors: MachineReportBody<'machineHarnessDescriptors'>['descriptors'] = [],
): Array<{ kind: MachineReportKindName; body: unknown }> {
  return [
    { kind: 'machineInventory', body: inventory },
    { kind: 'machineHarnessDescriptors', body: { descriptors } },
  ]
}

/** A raw test socket as a {@link ReportLink}: the frames it receives from now on, and a send. */
export function socketReportLink(socket: {
  send(data: string): void
  on(event: 'message', listener: (raw: { toString(): string }, isBinary: boolean) => void): unknown
}): ReportLink {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    try {
      frames.push(JSON.parse(raw.toString()) as ControlMessage)
    } catch {
      // Not a control frame.
    }
  })
  return {
    send: (message) => socket.send(JSON.stringify(message)),
    async waitFor(matches, timeoutMs = 15_000) {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        const found = frames.find(matches)
        if (found) return found
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      throw new Error(`no matching frame within ${timeoutMs} ms`)
    },
  }
}

/** Each test daemon database's report history, kept across its links as its database keeps it. */
const socketHistories = new Map<string, ReturnType<typeof daemonReportHistory>>()

/**
 * Report a machine's inventory over a raw test socket, as its daemon does when it changed
 * (POD-8005): the report handshake on this link, then the two reports, and wait until the server
 * saved them. The history of `databaseId` is kept across calls, so a second link of the same
 * daemon goes on numbering where the first stopped. The socket's daemon must have accepted
 * `machine.reports.v1`.
 */
export async function reportInventoryOverSocket(
  socket: Parameters<typeof socketReportLink>[0],
  databaseId: string,
  inventory: MachineReportBody<'machineInventory'>,
): Promise<void> {
  let reports = socketHistories.get(databaseId)
  if (!reports) {
    reports = daemonReportHistory(databaseId)
    socketHistories.set(databaseId, reports)
  }
  await reports.attach(socketReportLink(socket))
  await reports.send(inventoryValueItems(inventory))
}

/**
 * End a machine command over a raw test socket whose daemon reported through
 * {@link reportInventoryOverSocket} on this link: one `machineCommandResult` report in the same
 * history, waiting until the server saved it.
 */
export async function reportCommandResultOverSocket(
  databaseId: string,
  body: MachineReportBody<'machineCommandResult'>,
): Promise<void> {
  const reports = socketHistories.get(databaseId)
  if (!reports) throw new Error(`no report link for ${databaseId}: report the inventory first`)
  const saved = await reports.send([{ kind: 'machineCommandResult', body }])
  if (saved.refused.length) throw new Error(`the command result was refused: ${body.id}`)
}

/** Disk-discovery input as individual saved values and removals, in one report batch. */
export async function reportFoundConversations(
  registry: SessionRegistry,
  machineId: MachineId | string,
  input: {
    conversations: readonly ConversationDiscoveryWire[]
    diagnostics: ConversationDiagnosticWire[]
    removed?: string[]
  },
): Promise<void> {
  await reportBatchToServer(registry, machineId, [
    ...input.conversations.map((body) => ({ kind: 'foundConversation' as const, body })),
    ...(input.removed ?? []).map((id) => ({
      kind: 'foundConversation' as const,
      body: { id },
      removed: true as const,
    })),
    { kind: 'conversationScanDiagnostics', body: { diagnostics: input.diagnostics } },
  ])
}
