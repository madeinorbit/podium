/**
 * THE CHATGPT PLAN MODULE (credential management §11; epic Task 14): the sign-in, the keeper,
 * and the machine that listens for the browser's return.
 *
 * - THE SIGN-IN ({@link ChatgptSignInFlow}) reads and writes rows only, so any server process
 *   serves it, an `api` process included (POD-8189): it is an api service
 *   (`ApiServices.chatgptSignIn`, built by {@link composeChatgptSignIn}). A machine's listener is
 *   the machine command `chatgpt.listen` (`listen-command.ts`), created with the attempt.
 * - THE KEEPER ({@link ChatgptPlanService}, `registry.modules.chatgptPlan`) issues and renews the
 *   plan's tokens for the machine process.
 */

import { createLogger } from '@podium/logger'
import type { CredentialId, MachineId, UserId } from '@podium/model'
import { ChatgptListenCommandBody } from '@podium/protocol/daemon'
import { CLIENT_REFUSAL, type RefusalCode } from '../../../client-refusal'
import type { SessionStore } from '../../../store'
import type { CredentialRecord } from '../../../store/credentials'
import { getMachineCommand, MachineCommandRefusedError } from '../../machine-commands'
import {
  type ChatgptCallback,
  ChatgptSignIn,
  type ChatgptSignInStatus,
  parseCallbackAddress,
  SignInRefused,
} from './authorize'
import { chatgptHostId } from './host-id'
import { ChatgptPlanKeeper } from './keeper'
import {
  CHATGPT_LISTEN_KIND,
  cancelChatgptListen,
  createChatgptListen,
  listenerNotice,
  listenerOpenOnPort,
} from './listen-command'
import { CHATGPT_DEFAULT_PORT, type FetchLike } from './openai'

const log = createLogger('server:chatgpt-plan')

/** The machine cannot listen for this sign-in; the person can paste instead. */
export class LoopbackUnavailable extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return 'BAD_REQUEST'
  }
  override readonly name = 'LoopbackUnavailable'
}

export type ChatgptSignInVia = 'machine' | 'paste'

/** A port OpenAI accepts when 1455 is taken: only the port may vary (§11). */
const fallbackPort = (random: () => number): number => 49_152 + Math.floor(random() * 16_000)

/** The sentence of a machine that takes no command now. */
const REFUSED_SENTENCE = 'That machine cannot listen for a sign-in now.'

/** Signing in with ChatGPT, from rows: any server process serves every step. */
export class ChatgptSignInFlow {
  constructor(
    readonly signIn: ChatgptSignIn,
    private readonly store: SessionStore,
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * Start a sign-in. With a machine, the attempt and its listener (`chatgpt.listen`) are saved in
   * one transaction: on 1455, or on one other port while a listener of that machine is open on
   * 1455. An offline machine is no refusal: its command waits, and the status says so.
   */
  async start(i: {
    ownerUserId: UserId
    label?: string
    machineId?: MachineId
    credentialId?: CredentialId
  }): Promise<{ attemptId: string; authorizeUrl: string; via: ChatgptSignInVia }> {
    const base = {
      ownerUserId: i.ownerUserId,
      ...(i.label ? { label: i.label } : {}),
      ...(i.credentialId ? { credentialId: i.credentialId } : {}),
    }
    const machineId = i.machineId
    if (!machineId) {
      const started = await this.signIn.start({ ...base, port: CHATGPT_DEFAULT_PORT })
      return { ...started, via: 'paste' }
    }
    const port = (await listenerOpenOnPort(this.store, machineId, CHATGPT_DEFAULT_PORT))
      ? fallbackPort(this.random)
      : CHATGPT_DEFAULT_PORT
    try {
      const started = await this.signIn.start({ ...base, port }, async (saved) => {
        await createChatgptListen(this.store, {
          ...saved,
          machineId,
          ownerUserId: i.ownerUserId,
          port,
        })
      })
      return { ...started, via: 'machine' }
    } catch (error) {
      if (!(error instanceof MachineCommandRefusedError)) throw error
      log.info('a ChatGPT sign-in listener was refused', { machineId, refusal: error.refusal })
      throw new LoopbackUnavailable(
        `${REFUSED_SENTENCE} Pick another, or paste the address instead.`,
      )
    }
  }

  /** Complete an attempt from the address the person pasted; its listener is cancelled. */
  async completePasted(i: {
    attemptId: string
    pastedUrl: string
    actorUserId: UserId
  }): Promise<ChatgptSignInStatus> {
    const callback = parseCallbackAddress(i.pastedUrl)
    if ('invalid' in callback) throw new SignInRefused(callback.invalid)
    return await this.signIn.complete({
      attemptId: i.attemptId,
      callback,
      actorUserId: i.actorUserId,
      alsoOnClaim: async () => await cancelChatgptListen(this.store, i.attemptId),
    })
  }

  async status(attemptId: string, ownerUserId: UserId): Promise<ChatgptSignInStatus> {
    return await this.signIn.status(
      attemptId,
      ownerUserId,
      async (row) => await listenerNotice(this.store, row),
    )
  }

  /**
   * A machine relayed a return for its `chatgpt.listen` command `commandId` (the machine process,
   * which holds the link). The command names the attempt; the state must still match it
   * (`complete` checks its hash). Resolves once it is applied, also when the attempt was
   * completed already or the return is refused: the caller then acknowledges it. Rejects only
   * for a failure of the database, so the machine sends it again after its next connect.
   */
  async onOauthLoopbackCallback(
    machineId: MachineId,
    commandId: string,
    callback: ChatgptCallback,
  ): Promise<void> {
    const command = await getMachineCommand(this.store, commandId)
    const body = ChatgptListenCommandBody.safeParse(command?.body)
    if (
      !command ||
      command.kind !== CHATGPT_LISTEN_KIND ||
      command.machineId !== machineId ||
      !body.success
    ) {
      log.warn('dropped a sign-in return no listener of this machine expects', {
        commandId,
        machineId,
      })
      return
    }
    const attempt = await this.store.chatgptSignInAttempts.get(body.data.attemptId)
    if (!attempt) return
    try {
      await this.signIn.complete({
        attemptId: attempt.id,
        callback,
        actorUserId: attempt.ownerUserId,
      })
    } catch (err) {
      if (!(err instanceof SignInRefused)) throw err
      log.info('a relayed ChatGPT sign-in was refused', { reason: err.message })
    }
  }
}

/**
 * The sign-in for a workspace's api services: its store, this server's host id, OpenAI (tests
 * pass a fake), and what follows a sign-in again to an existing credential (`afterRenew`: its
 * notices resolve and its running sessions restart, the machine process's today).
 */
export function composeChatgptSignIn(deps: {
  store: SessionStore
  now?: () => number
  fetch?: FetchLike | undefined
  afterRenew(record: CredentialRecord): Promise<void>
}): ChatgptSignInFlow {
  const signIn = new ChatgptSignIn({
    store: deps.store,
    hostId: async () => chatgptHostId(await deps.store.secrets.installationIdentity()),
    ...(deps.now ? { now: deps.now } : {}),
    afterRenew: async (record) => await deps.afterRenew(record),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  })
  return new ChatgptSignInFlow(signIn, deps.store)
}

/** The plan's keeper, for the machine process (`registry.modules.chatgptPlan`). */
export class ChatgptPlanService {
  constructor(readonly keeper: ChatgptPlanKeeper) {}
}

/**
 * Build the keeper for a server. It schedules renewals on the workspace's own store and
 * database; the call to OpenAI is the background worker's (`renew-job.ts`).
 */
export function composeChatgptPlan(deps: {
  store: SessionStore
  now: () => number
  /** OpenAI's endpoints; tests pass a fake. Absent: the global `fetch`. */
  fetch?: FetchLike | undefined
}): ChatgptPlanService {
  return new ChatgptPlanService(
    new ChatgptPlanKeeper({
      store: deps.store,
      now: deps.now,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    }),
  )
}
