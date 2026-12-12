/**
 * A TEST DAEMON'S `session.deliver` AND `session.retract` (POD-8062): what the daemon does with a
 * delivery, from the server's side of the link. The command is handed over as a `machineCommand`
 * frame; the daemon reads its text (the command file `text`) over the link and ends the command
 * with one `machineCommandResult` report. A real daemon ends it `succeeded` with a `queued`
 * receipt at once: its delivery queue holds the row, and the queue's `delivery` events settle it
 * later. The daemon's own steps are tested in `apps/daemon/src/runtime/deliver-command.test.ts`.
 */
import type { MachineId, SessionId } from '@podium/model'
import {
  type ControlMessage,
  MACHINE_COMMAND_FILE_CHUNK_BYTES,
  type MachineCommandMessage,
  SESSION_DELIVER_TEXT_FILE,
  type SessionDeliverCommandBody,
  type SessionRetractCommandBody,
  type SessionRetractCommandResult,
  sessionDeliverUploadFile,
  type TurnReceipt,
} from '@podium/protocol/daemon'
import type { DaemonControlPeer } from '../gateway/daemon-ports'
import type { SessionRegistry } from '../live/relay'
import { answerCommandFileRead } from '../modules/machine-commands/command-file-reads'
import { reportToServer } from './machine-reports'

const realSetTimeout = globalThis.setTimeout
const realNow = (): number => performance.timeOrigin + performance.now()
const step = async (): Promise<void> => await new Promise((resolve) => realSetTimeout(resolve, 2))

/** The receipt a daemon's delivery queue answers when it holds a row. */
export const QUEUED_RECEIPT: TurnReceipt = {
  outcome: 'queued',
  position: 1,
  deliveredAs: 'queue',
  at: '2026-01-01T00:00:00.000Z',
}

/** The `session.deliver` commands handed to the test daemon, for one session or all. */
export function deliverCommandsSent(
  frames: readonly ControlMessage[],
  sessionId?: SessionId | string,
): MachineCommandMessage[] {
  return commandsOfKind(frames, 'session.deliver', sessionId)
}

/** The `session.retract` commands handed to the test daemon, for one session or all. */
export function retractCommandsSent(
  frames: readonly ControlMessage[],
  sessionId?: SessionId | string,
): MachineCommandMessage[] {
  return commandsOfKind(frames, 'session.retract', sessionId)
}

function commandsOfKind(
  frames: readonly ControlMessage[],
  kind: string,
  sessionId?: SessionId | string,
): MachineCommandMessage[] {
  return frames.filter(
    (frame): frame is MachineCommandMessage =>
      frame.type === 'machineCommand' &&
      frame.kind === kind &&
      (sessionId === undefined || (frame.body as { sessionId?: string }).sessionId === sessionId),
  )
}

/** The body of a handed-over delivery. */
export const deliverBody = (command: MachineCommandMessage): SessionDeliverCommandBody =>
  command.body as SessionDeliverCommandBody

/** Wait for the `after`-th (default the first) `session.deliver` of `sessionId`. */
export async function nextDeliverCommand(
  frames: readonly ControlMessage[],
  sessionId: SessionId | string,
  opts: { after?: number; timeoutMs?: number } = {},
): Promise<MachineCommandMessage> {
  const deadline = realNow() + (opts.timeoutMs ?? 5_000)
  for (;;) {
    const next = deliverCommandsSent(frames, sessionId)[opts.after ?? 0]
    if (next) return next
    if (realNow() > deadline) throw new Error(`no session.deliver command for ${sessionId}`)
    await step()
  }
}

/**
 * Read one file of a handed-over command as the daemon does (`machineCommandFileRead`, a chunk at
 * a time), answered by the server's own read path. `undefined` when the server refuses it.
 */
export async function readCommandFile(
  registry: SessionRegistry,
  machineId: MachineId | string,
  commandId: string,
  name: string,
): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = []
  let offset = 0
  for (let n = 0; ; n++) {
    const answer = await answerCommandFileRead(
      // Resolved files only: the deliver kind stages nothing in file storage.
      { store: registry.sessionStore, files: {} as never },
      machineId as MachineId,
      {
        type: 'machineCommandFileRead',
        requestId: `read:${commandId}:${name}:${n}`,
        commandId,
        name,
        offset,
        length: MACHINE_COMMAND_FILE_CHUNK_BYTES,
      },
    )
    if (!answer.ok) return undefined
    const bytes = Buffer.from(answer.dataBase64 ?? '', 'base64')
    parts.push(bytes)
    offset += bytes.byteLength
    if (bytes.byteLength === 0 || offset >= (answer.size ?? 0)) break
  }
  return Buffer.concat(parts)
}

export interface DeliveredTurn {
  readonly command: MachineCommandMessage
  readonly body: SessionDeliverCommandBody
  readonly sessionId: string
  readonly rowId: string
  /** The text the daemon read; `undefined` when the server refused the read. */
  readonly text: string | undefined
}

/**
 * The text each delivery's daemon read, by registry and command id. The server answers a read
 * only while the command runs, so the text is kept from the read the test daemon made before it
 * ended the command: a test that looks at its deliveries afterwards still sees what was typed.
 */
const textsRead = new WeakMap<SessionRegistry, Map<string, string>>()

/** A delivery's text as its daemon read it: kept from the first read that the server answered. */
export async function deliveredText(
  registry: SessionRegistry,
  machineId: MachineId | string,
  commandId: string,
): Promise<string | undefined> {
  let texts = textsRead.get(registry)
  if (!texts) {
    texts = new Map()
    textsRead.set(registry, texts)
  }
  const kept = texts.get(commandId)
  if (kept !== undefined) return kept
  const bytes = await readCommandFile(registry, machineId, commandId, SESSION_DELIVER_TEXT_FILE)
  if (bytes === undefined) return undefined
  const text = new TextDecoder().decode(bytes)
  texts.set(commandId, text)
  return text
}

/** A handed-over delivery with the text the daemon reads for it. */
export async function deliveredTurn(
  registry: SessionRegistry,
  machineId: MachineId | string,
  command: MachineCommandMessage,
): Promise<DeliveredTurn> {
  const body = deliverBody(command)
  return {
    command,
    body,
    sessionId: body.sessionId,
    rowId: body.rowId,
    text: await deliveredText(registry, machineId, command.id),
  }
}

/** Every delivery handed over for `sessionId` so far, with its text. */
export async function deliveredTurns(
  registry: SessionRegistry,
  machineId: MachineId | string,
  frames: readonly ControlMessage[],
  sessionId?: SessionId | string,
): Promise<DeliveredTurn[]> {
  const out: DeliveredTurn[] = []
  for (const command of deliverCommandsSent(frames, sessionId))
    out.push(await deliveredTurn(registry, machineId, command))
  return out
}

/** The bytes of a delivery's `index`-th held upload, as the daemon reads them. */
export async function deliveredUpload(
  registry: SessionRegistry,
  machineId: MachineId | string,
  command: MachineCommandMessage,
  index: number,
): Promise<Uint8Array | undefined> {
  return await readCommandFile(registry, machineId, command.id, sessionDeliverUploadFile(index))
}

/**
 * End a handed-over delivery as the daemon would: `succeeded` with `receipt` (default `queued`),
 * or `failed` with `reason`.
 */
export async function endDeliver(
  registry: SessionRegistry,
  machineId: MachineId | string,
  command: MachineCommandMessage,
  end:
    | { state?: 'succeeded'; receipt?: TurnReceipt }
    | { state: 'failed'; reason: string; receipt?: TurnReceipt }
    | { state: 'cancelled' } = {},
): Promise<void> {
  const state = end.state ?? 'succeeded'
  const receipt = 'receipt' in end ? end.receipt : undefined
  // A daemon reads the text before it ends a delivery it ran.
  if (state !== 'cancelled') await deliveredText(registry, machineId, command.id)
  await reportToServer(registry, machineId, 'machineCommandResult', {
    epoch: command.epoch,
    id: command.id,
    state,
    ...(end.state === 'failed' ? { reason: end.reason } : {}),
    ...(state === 'succeeded'
      ? { result: { receipt: receipt ?? QUEUED_RECEIPT } }
      : receipt
        ? { result: { receipt } }
        : {}),
  } as never)
}

/** End a handed-over retract as the daemon would. */
export async function endRetract(
  registry: SessionRegistry,
  machineId: MachineId | string,
  command: MachineCommandMessage,
  result: SessionRetractCommandResult | { failed: string },
): Promise<void> {
  await reportToServer(registry, machineId, 'machineCommandResult', {
    epoch: command.epoch,
    id: command.id,
    ...('failed' in result
      ? { state: 'failed', reason: result.failed }
      : { state: 'succeeded', result }),
  } as never)
}

/** The row a retract names. */
export const retractBody = (command: MachineCommandMessage): SessionRetractCommandBody =>
  command.body as SessionRetractCommandBody

/**
 * A TRANSPORT THAT TAKES EVERY DELIVERY AT ONCE, as a real daemon's delivery queue does: each
 * `session.deliver` handed over is ended `succeeded` with a `queued` receipt (custody, not
 * delivery: the row settles on the queue's `delivery` event). `receipt` answers another receipt
 * for a row. Every frame still reaches `transport` first.
 */
export function takingDeliveries(
  registry: SessionRegistry,
  machineId: MachineId | string,
  transport: (message: ControlMessage) => void,
  opts: { receipt?: (body: SessionDeliverCommandBody) => TurnReceipt | undefined } = {},
): (message: ControlMessage) => void {
  const seen = new Set<string>()
  return (message) => {
    transport(message)
    if (message.type !== 'machineCommand' || message.kind !== 'session.deliver') return
    if (seen.has(message.id)) return
    seen.add(message.id)
    const receipt = opts.receipt?.(deliverBody(message)) ?? QUEUED_RECEIPT
    void (async () => {
      // The daemon reads the text before anything is typed.
      await deliveredText(registry, machineId, message.id)
      await endDeliver(
        registry,
        machineId,
        message,
        receipt.outcome === 'queued' || receipt.outcome === 'accepted'
          ? { receipt }
          : {
              state: 'failed',
              reason: receipt.outcome === 'refused' ? receipt.refusal.reason : 'unverified',
              receipt,
            },
      )
    })()
  }
}

/**
 * A handed-over delivery as the old send frame named its fields, for tests that read a row's
 * text, mode and recovery flag: the body, the text the daemon reads, the row id as its turn id.
 */
export interface DeliveredSend extends Omit<SessionDeliverCommandBody, 'recovery'> {
  readonly command: MachineCommandMessage
  readonly turnId: string
  readonly text: string | undefined
  readonly deliveryRecovery: boolean
  readonly initialPrompt: boolean
}

/** Every delivery handed over (for `sessionId`, or all), in the old frame's words. */
export async function deliveredSends(
  registry: SessionRegistry,
  machineId: MachineId | string,
  frames: readonly ControlMessage[],
  sessionId?: SessionId | string,
): Promise<DeliveredSend[]> {
  const out: DeliveredSend[] = []
  for (const turn of await deliveredTurns(registry, machineId, frames, sessionId)) {
    const { recovery, initialPrompt, ...body } = turn.body
    out.push({
      ...body,
      command: turn.command,
      turnId: turn.rowId,
      text: turn.text,
      deliveryRecovery: recovery === true,
      initialPrompt: initialPrompt === true,
    })
  }
  return out
}

/** Wait until the session has no open `session.deliver` (the test daemon's end has landed). */
export async function deliveriesSettled(
  registry: SessionRegistry,
  sessionId: SessionId | string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = realNow() + timeoutMs
  for (;;) {
    const open = await registry.sessionStore.machineCommands.openOfKindInPartition(
      `session:${sessionId}`,
      'session.deliver',
    )
    if (!open) return
    if (realNow() > deadline) throw new Error(`${open.id} is still open`)
    await step()
  }
}

/**
 * A `session.deliver` frame as a test daemon records it behind {@link withDeliveredText}: the
 * command, its body's fields, and the text the daemon read, in the words of the old send frame.
 */
export type DeliveredFrame = MachineCommandMessage &
  Omit<SessionDeliverCommandBody, 'recovery' | 'initialPrompt'> & {
    readonly turnId: string
    readonly text: string
    readonly deliveryRecovery: boolean
    readonly initialPrompt: boolean
  }

/** The deliveries a {@link withDeliveredText} transport recorded, for one session or all. */
export function deliveredFrames(
  frames: readonly ControlMessage[],
  sessionId?: SessionId | string,
): DeliveredFrame[] {
  return frames.filter(
    (frame): frame is DeliveredFrame =>
      frame.type === 'machineCommand' &&
      frame.kind === 'session.deliver' &&
      'turnId' in frame &&
      (sessionId === undefined || (frame as DeliveredFrame).sessionId === sessionId),
  )
}

/**
 * A TEST DAEMON THAT READS EACH DELIVERY'S TEXT AS IT IS HANDED OVER, as a real one does
 * before it types anything. Every other frame reaches `transport` at once; a `session.deliver`
 * reaches it once its text is read, carrying the body's fields and the text
 * ({@link DeliveredFrame}), so a test can read a delivery synchronously from its frame list.
 */
export function withDeliveredText(
  registry: SessionRegistry,
  machineId: MachineId | string,
  transport: DaemonControlPeer,
): DaemonControlPeer {
  const wrap =
    (send: (message: ControlMessage) => void) =>
    (message: ControlMessage): void => {
      if (message.type !== 'machineCommand' || message.kind !== 'session.deliver') {
        send(message)
        return
      }
      void (async () => {
        const turn = await deliveredTurn(registry, machineId, message)
        const { recovery, initialPrompt, ...body } = turn.body
        send({
          ...message,
          ...body,
          turnId: turn.rowId,
          text: turn.text ?? '',
          deliveryRecovery: recovery === true,
          initialPrompt: initialPrompt === true,
        } as DeliveredFrame)
      })()
    }
  if (typeof transport === 'function') return wrap(transport)
  return {
    send: wrap(transport.send.bind(transport)),
    sendInput: (input) => transport.sendInput(input),
  }
}
