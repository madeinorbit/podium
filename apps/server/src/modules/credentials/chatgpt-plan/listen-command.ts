/**
 * THE MACHINE THAT LISTENS FOR A CHATGPT SIGN-IN'S RETURN, AS A MACHINE COMMAND (POD-8189;
 * credential management §11).
 *
 * A sign-in that names a machine stores, in the transaction that saves its attempt row, one
 * `chatgpt.listen` command (id `chatgpt-listen:<attempt id>`, one per attempt; partition
 * `chatgpt-listen:<machine>:<port>`, since the daemon listens once per port; start-by 60 s, a
 * person waits in the browser). Its body names no secret: the daemon compares the SHA-256 of a
 * return's `state` with the attempt's `stateHash`. Nothing about it is held in a server process:
 *
 * - THE RETURN. The daemon relays the browser's return as `oauthLoopbackCallback` with the
 *   command id; the machine process applies it (`ChatgptPlanService.onOauthLoopbackCallback`:
 *   the command's attempt, the claim, the code exchange outside any transaction, the finish) and
 *   acknowledges it, also when the attempt was completed already. The command then ends
 *   `succeeded`.
 * - THE END ({@link chatgptListenEnded}, wherever it ended: the machine's report, a cancel, the
 *   background worker's expiry, the machine's removal). Database only, never a throw: an attempt
 *   that still waits gets `listener_end`, the reason the listener stopped; a claimed, finished or
 *   deleted attempt is left alone. The attempt itself goes on until its own ten minutes: a paste
 *   still completes it.
 * - A PASTE cancels the open command in its claim's transaction (a row write; the daemon closes
 *   the listener).
 *
 * WHO IS CHECKED, WHO SEES IT. `on_behalf_of` is the attempt's owner, whose use of the machine is
 * checked again at hand-over (`recheck: 'use'`). The attempt row is what the person sees
 * (`chatgptSignInStatus` reads `listener_end` and this command), so the kind has no effect record
 * of its own (docs/agents/command-status.md: "If a natural record already changes with the
 * command, use it instead"); nothing publishes the port or the state.
 */
import type { MachineId, UserId } from '@podium/model'
import {
  ChatgptListenCommandBody,
  ChatgptListenCommandResult,
  type MachineCommandKind,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../../store'
import type { ChatgptAttemptRow } from '../../../store/chatgpt-sign-in-attempts'
import {
  type CommandEndedContext,
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  getMachineCommand,
  type MachineCommandView,
  onCommandEnded,
} from '../../machine-commands'

export const CHATGPT_LISTEN_KIND = 'chatgpt.listen' as const satisfies MachineCommandKind

/** How long a `chatgpt.listen` waits for its machine before it expires: a person is in a browser. */
export const CHATGPT_LISTEN_START_BY_MS = 60_000

/** The `listener_end` of a listener whose machine never took the command (it expired unsent). */
export const LISTENER_NOT_CONNECTED = 'not-connected'

/** The command id of an attempt's listener: one per attempt, and the attempt id is new each time. */
export const chatgptListenCommandId = (attemptId: string): string => `chatgpt-listen:${attemptId}`

/** One listener per port on one machine, as the daemon allows. */
export const chatgptListenPartition = (machineId: MachineId, port: number): string =>
  `chatgpt-listen:${machineId}:${port}`

defineCommandKind<ChatgptListenCommandBody>({
  kind: CHATGPT_LISTEN_KIND,
  schema: ChatgptListenCommandBody,
  // The owner's use of the machine, again at hand-over: a member who lost it meanwhile listens on
  // nothing there.
  recheck: 'use',
})

/** Whether a listener is open on `port` of the machine: the next sign-in takes another port. */
export async function listenerOpenOnPort(
  store: SessionStore,
  machineId: MachineId,
  port: number,
): Promise<boolean> {
  return (
    (await store.machineCommands.openOfKindInPartition(
      chatgptListenPartition(machineId, port),
      CHATGPT_LISTEN_KIND,
    )) !== undefined
  )
}

/**
 * Create an attempt's listener, in the caller's transaction (the one that saves the attempt).
 * Throws `MachineCommandRefusedError` for a machine that takes no command now: the start is
 * refused with the attempt.
 */
export async function createChatgptListen(
  store: SessionStore,
  i: {
    attemptId: string
    machineId: MachineId
    ownerUserId: UserId
    port: number
    stateHash: string
    expiresAt: number
    now: number
  },
): Promise<MachineCommandView> {
  const made = await createMachineCommand(
    store,
    {
      id: chatgptListenCommandId(i.attemptId),
      machineId: i.machineId,
      kind: CHATGPT_LISTEN_KIND,
      partition: chatgptListenPartition(i.machineId, i.port),
      body: {
        attemptId: i.attemptId,
        port: i.port,
        stateHash: i.stateHash,
        notAfter: i.expiresAt,
      } satisfies ChatgptListenCommandBody,
      onBehalfOf: i.ownerUserId,
      startBy: i.now + CHATGPT_LISTEN_START_BY_MS,
    },
    { now: i.now },
  )
  // A new attempt id names a new command: one that existed is a broken invariant (rule 3c).
  if (!made.created) throw new Error(`the listener of ${i.attemptId} existed before its attempt`)
  return made.command
}

/** Stop an attempt's listener, in the caller's transaction (a paste's claim). */
export async function cancelChatgptListen(store: SessionStore, attemptId: string): Promise<void> {
  await cancelMachineCommand(store, chatgptListenCommandId(attemptId))
}

/** What a stopped listener left on its attempt: the command's reason, or how it ended. */
export function listenerEndOf(command: MachineCommandView): string {
  if (command.state === 'expired') return LISTENER_NOT_CONNECTED
  if (command.state === 'cancelled') return 'cancelled'
  return command.reason ?? command.state
}

/**
 * The end of an attempt's `chatgpt.listen`, in the transaction that ended it, in any process.
 * Database only and never a throw for what it can expect: a relayed return (`succeeded`) leaves
 * the outcome to the completion; an attempt claimed, finished or deleted is left alone (the
 * guarded write changes nothing); the same end twice writes the same value.
 */
export async function chatgptListenEnded(
  command: MachineCommandView,
  ctx: Pick<CommandEndedContext, 'store'>,
): Promise<void> {
  if (command.state === 'succeeded') return
  const body = ChatgptListenCommandBody.safeParse(command.body)
  if (!body.success) return
  await ctx.store.chatgptSignInAttempts.noteListenerEnd(body.data.attemptId, listenerEndOf(command))
}

onCommandEnded(CHATGPT_LISTEN_KIND, async (command, ctx) => {
  await chatgptListenEnded(command, ctx)
})

/** Why the listener stopped, in a person's words, for the sentence of {@link listenerNotice}. */
function stoppedBecause(end: string, command: MachineCommandView | undefined): string {
  const result = ChatgptListenCommandResult.safeParse(command?.result)
  const message = result.success ? result.data.message?.replace(/\.$/, '') : undefined
  switch (end) {
    case 'port-in-use':
    case 'listen-failed':
      return message ?? 'it could not listen'
    case 'timed-out':
      return 'the time ran out'
    case 'interrupted':
      return 'the machine restarted while waiting for the browser'
    case 'access-ended':
      return 'you may no longer use it'
    case 'machine-deleted':
      return 'it was removed from the workspace'
    case 'cancelled':
      return 'it was cancelled'
    default:
      return end
  }
}

/**
 * What a waiting attempt's person reads when its machine stopped listening, or `undefined` while
 * it listens. Reads the command (for its machine and its result) and the machine's name.
 */
export async function listenerNotice(
  store: SessionStore,
  attempt: Pick<ChatgptAttemptRow, 'id' | 'listenerEnd'>,
): Promise<string | undefined> {
  if (attempt.listenerEnd === null) return undefined
  const command = await getMachineCommand(store, chatgptListenCommandId(attempt.id))
  const machine = command ? await store.machines.getMachine(command.machineId) : undefined
  const name = machine?.name ?? 'The machine'
  if (attempt.listenerEnd === LISTENER_NOT_CONNECTED) {
    return `${name} is not connected; paste the address the browser shows.`
  }
  return `${name} stopped listening (${stoppedBecause(attempt.listenerEnd, command)}). Paste the address the browser shows, or start again.`
}
